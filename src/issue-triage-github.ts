import { createPrivateKey, sign } from 'node:crypto';
import { id, isActor, record, utc, type TriageConfig } from './issue-triage-config.ts';
import { requestJson, TriageFault } from './issue-triage-http.ts';

const origin = 'https://api.github.com';
export const pageLimit = 12;
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const denied = () => new TriageFault('app-identity-or-scope');
type Token = { value: string; expires: number };

export function createIssueGitHub(slug: string, settings: TriageConfig, credential: string | undefined, fetcher: typeof fetch = fetch) {
  const { app, repositoryId } = settings;
  const personal = app.auth === 'token' ? credential : undefined;
  if (app.auth === 'token' && !/^github_pat_[A-Za-z0-9_]{20,500}$/.test(personal ?? '')) throw new TriageFault('fine-grained-token-unavailable');
  const key = app.auth === 'token' ? undefined : (() => {
    try {
      if (!credential || credential.length > 16_384) throw denied();
      const result = createPrivateKey(credential);
      if (result.asymmetricKeyType !== 'rsa' || (result.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw denied();
      return result;
    } catch { throw new TriageFault('app-key-unavailable'); }
  })();
  const prefix = `/repos/${slug}`;
  let readToken: Promise<Token> | undefined;
  let writeToken: Promise<Token> | undefined;
  let historyToken: Promise<Token> | undefined;
  function jwt() {
    if (app.auth === 'token' || !key) throw denied();
    const t = Math.floor(Date.now() / 1000);
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: t - 60, exp: t + 480, iss: app.id })}`;
    return `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), key).toString('base64url')}`;
  }
  const api = (path: string, auth: string, input?: unknown, max?: number) => requestJson(fetcher, origin, path, auth,
    { github: true, ...(input !== undefined ? { method: 'POST' as const, input } : {}), max });
  const permissions = (raw: unknown, desired: Record<string, string>) => {
    const p = record(raw);
    return !!p && Object.entries(p).every(([name, access]) => name === 'metadata' ? access === 'read' : desired[name] === access) &&
      Object.entries(desired).every(([name, access]) => p[name] === access);
  };
  const isRepo = (raw: unknown) => {
    const repo = record(raw);
    return !!repo && id(repo.id) === repositoryId && repo.full_name === slug && repo.archived === false && repo.disabled === false && repo.has_issues === true;
  };
  async function mint(write: boolean, history = false): Promise<Token> {
    if (write && !settings.effects.labels && !settings.effects.reply) throw denied();
    // A personal token cannot be narrowed here: the write gate above and the fixed repository prefix bound its use.
    if (app.auth === 'token') return { value: personal!, expires: Infinity };
    const auth = jwt();
    const installation = record(await api(`/app/installations/${app.installationId}`, auth));
    const p = record(installation?.permissions);
    const allowed = history ? ['metadata', 'issues', 'contents', 'pull_requests'] : ['metadata', 'issues', 'contents'];
    if (!installation || id(installation.id) !== app.installationId || id(installation.app_id) !== app.id ||
        installation.suspended_at !== null || !p || Object.entries(p).some(([name, access]) =>
          !allowed.includes(name) || (access !== 'read' && !(name === 'issues' && access === 'write'))) ||
        (history ? p.pull_requests !== 'read' : p.contents !== 'read') ||
        (p.issues !== 'write' && (write || p.issues !== 'read'))) throw denied();
    const permission: Record<string, string> = history ? { issues: 'read', pull_requests: 'read' }
      : write ? { issues: 'write' } : { issues: 'read', contents: 'read' };
    const result = record(await api(`/app/installations/${app.installationId}/access_tokens`, auth, { repository_ids: [Number(repositoryId)], permissions: permission }));
    const expires = Date.parse(utc(result?.expires_at) ?? '');
    if (!result || typeof result.token !== 'string' || !/^[A-Za-z0-9_.-]{1,8192}$/.test(result.token) || !Number.isFinite(expires) ||
        expires <= Date.now() + 60_000 || !permissions(result.permissions, permission)) throw denied();
    const list = record(await api('/installation/repositories?per_page=2', result.token));
    const accessible = Array.isArray(list?.repositories) && list.repositories.length === 1 ? record(list.repositories[0]) : undefined;
    if (list?.total_count !== 1 || !accessible || id(accessible.id) !== repositoryId || accessible.full_name !== slug) throw denied();
    return { value: result.token, expires };
  }
  async function access(write: boolean): Promise<string> {
    const saved = write ? writeToken : readToken;
    if (saved && (await saved).expires > Date.now() + 60_000) return (await saved).value;
    const pending = mint(write);
    if (write) writeToken = pending; else readToken = pending;
    try { return (await pending).value; }
    catch (error) {
      if (write && writeToken === pending) writeToken = undefined;
      if (!write && readToken === pending) readToken = undefined;
      throw error;
    }
  }
  async function read(path: string, max?: number) { return api(path, await access(false), undefined, max); }
  async function historyAccess(): Promise<string> {
    if (historyToken && (await historyToken).expires > Date.now() + 60_000) return (await historyToken).value;
    const pending = mint(false, true);
    historyToken = pending;
    try { return (await pending).value; }
    catch (error) { if (historyToken === pending) historyToken = undefined; throw error; }
  }
  async function checkedHistoryAccess(): Promise<string> {
    if (!id(repositoryId) || (app.auth !== 'token' && (!id(app.id) || !id(app.installationId))) ||
        !/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(slug) || ['.', '..'].includes(slug.split('/')[1]!)) throw denied();
    const auth = await historyAccess();
    if (!isRepo(await api(prefix, auth))) throw denied();
    return auth;
  }
  async function readPages(path: string, perPage: number, auth?: string): Promise<unknown[]> {
    const rows: unknown[] = [];
    for (let page = 1; page <= pageLimit; page++) {
      const pagePath = `${path}${path.includes('?') ? '&' : '?'}per_page=${perPage}&page=${page}`;
      const data = auth ? await api(pagePath, auth, undefined, 4 * 1024 * 1024) : await read(pagePath, 4 * 1024 * 1024);
      if (!Array.isArray(data) || data.length > perPage) throw new TriageFault('unexpected-github-page');
      rows.push(...data);
      if (data.length < perPage) return rows;
    }
    throw new TriageFault('github-page-cap');
  }
  const issuePath = (issue: number) => {
    if (!id(issue)) throw denied();
    return `${prefix}/issues/${issue}`;
  };
  const gitPath = (kind: 'commits' | 'trees' | 'blobs', sha: string) => {
    if (!/^[a-f0-9]{40}$/.test(sha)) throw denied();
    return `${prefix}/git/${kind}/${sha}`;
  };
  return {
    async preflight(): Promise<void> {
      if (app.auth === 'token') {
        if (!isRepo(await read(prefix)) || !isActor(app, await read('/user'))) throw denied();
        return;
      }
      const identity = record(await api('/app', jwt()));
      if (!identity || id(identity.id) !== app.id || `${identity.slug}[bot]` !== app.botLogin || !isRepo(await read(prefix))) throw denied();
      if (!isActor(app, await read(`/users/${encodeURIComponent(app.botLogin)}`))) throw denied();
      if (settings.effects.labels || settings.effects.reply) await access(true);
    },
    issuePage: (since: string, page: number, perPage: number) => read(
      `${prefix}/issues?state=all&sort=updated&direction=asc&since=${encodeURIComponent(since)}&per_page=${perPage}&page=${page}`,
      4 * 1024 * 1024),
    issue: (number: number) => read(issuePath(number)),
    /** Opt-in history read only. Never used by the default Issue #1 preflight or read token. */
    async historyPage(list: 'issues' | 'pulls', sort: 'created' | 'updated', page: number, perPage: number) {
      if ((list !== 'issues' && list !== 'pulls') || (sort !== 'created' && sort !== 'updated') || !id(page) ||
          !Number.isSafeInteger(perPage) || perPage < 1 || perPage > 8) throw denied();
      const auth = await checkedHistoryAccess();
      const direction = sort === 'created' ? 'asc' : 'desc';
      return api(`${prefix}/${list}?state=all&sort=${sort}&direction=${direction}&per_page=${perPage}&page=${page}`, auth, undefined, 4 * 1024 * 1024);
    },
    async historyPull(number: number): Promise<unknown> {
      if (!id(number)) throw denied();
      return api(`${prefix}/pulls/${number}`, await checkedHistoryAccess());
    },
    async historyComments(number: number): Promise<unknown[]> {
      const path = `${issuePath(number)}/comments`;
      return readPages(path, 8, await checkedHistoryAccess());
    },
    issueEvents: (number: number): Promise<unknown[]> => readPages(`${issuePath(number)}/events`, 30),
    labels: () => readPages(`${prefix}/labels`, 50),
    comments: (number: number) => readPages(`${issuePath(number)}/comments`, 30),
    git: (kind: 'commits' | 'trees' | 'blobs', sha: string) => read(gitPath(kind, sha)),
    async addLabel(number: number, name: string, beforeDispatch: () => Promise<() => void>): Promise<void> {
      if (!settings.effects.labels || !Object.values(settings.policy.labels).flat().includes(name)) throw denied();
      const auth = await access(true);
      const assertOwned = await beforeDispatch();
      assertOwned();
      await api(`${issuePath(number)}/labels`, auth, { labels: [name] });
    },
    async postReply(number: number, reply: string, marker: string, beforeDispatch: () => Promise<() => void>): Promise<void> {
      if (!settings.effects.reply || !settings.policy.allowReply || reply.length > 360 || /[\r\n<>]/.test(reply) || !/^<!-- nightcrew-(?:triage|history)-v1:[a-f0-9]{64} -->$/.test(marker)) throw denied();
      const auth = await access(true);
      const assertOwned = await beforeDispatch();
      assertOwned();
      await api(`${issuePath(number)}/comments`, auth, { body: `${reply}\n\n${marker}` });
    },
  };
}
export type IssueGitHub = ReturnType<typeof createIssueGitHub>;
