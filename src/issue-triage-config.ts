import { createHash } from 'node:crypto';
import type { Config } from './types.ts';
import type { IssueTriagePacket } from './issue-triage.ts';
import { withoutCredentials } from './triage-model.ts';

export type TriageHistoryConfig = {
  repositoryId: string;
  repositorySlug: string;
  app?: { id: string; installationId: string };
  review?: 'report' | 'publish';
};

/** `token` identifies one personal-token owner: their numeric user ID and login. Otherwise a GitHub App and its bot. */
export type TriageIdentity = { auth?: undefined; id: string; installationId: string; botId: string; botLogin: string } |
  { auth: 'token'; botId: string; botLogin: string };

export type TriageConfig = {
  repositoryId: string;
  app: TriageIdentity;
  startAt: string;
  commit: string;
  evidence: { path: string; startLine: number; endLine: number }[];
  policy: IssueTriagePacket['policy'] & { holdLabels: string[] };
  worker: { origin: string; route: string };
  effects: { labels: boolean; reply: boolean };
  history?: TriageHistoryConfig;
};

/** The exact account that writes NightCrew's effects. */
export const isActor = (app: TriageIdentity, raw: unknown) => {
  const user = record(raw);
  return id(user?.id) === app.botId && user?.login === app.botLogin && user.type === (app.auth === 'token' ? 'User' : 'Bot');
};
/** App mode keeps separate keys per capability; token mode has one repository-scoped personal token. */
export function triageCredential(app: TriageIdentity, env: NodeJS.ProcessEnv, history = false): string | undefined {
  if (app.auth === 'token') return env.GH_TOKEN?.trim() || undefined;
  const key = env.NIGHTCREW_TRIAGE_APP_KEY;
  if (!history) return key;
  const separate = env.NIGHTCREW_HISTORY_APP_KEY;
  return separate?.trim() && separate.trim() !== key?.trim() ? separate : undefined;
}
export const groups = ['type', 'area', 'priority', 'platform'] as const;
export const sha = /^[a-f0-9]{40}$/;
export const hashTriage = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
export const id = (v: unknown): string | undefined => {
  const s = typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : v;
  return typeof s === 'string' && /^[1-9]\d{0,15}$/.test(s) && Number.isSafeInteger(Number(s)) ? s : undefined;
};
export const utc = (v: unknown): string | undefined => {
  if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(v)) return;
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return;
  const normalized = new Date(t).toISOString();
  if (normalized === (v.length === 20 ? v.replace('Z', '.000Z') : v)) return normalized;
};
const opaque = (v: unknown): v is string => typeof v === 'string' && /^[\w][\w.:-]{0,127}$/.test(v) && withoutCredentials(v);
const label = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= 50 && v.trim() === v &&
  !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(v) && withoutCredentials(v);
const pathsafe = (v: unknown): v is string => typeof v === 'string' && v.length <= 240 && /^[\p{L}\p{N}._/ -]+$/u.test(v) &&
  v.split('/').every(part => part.trim() && !['.', '..', '.git'].includes(part.toLowerCase())) && withoutCredentials(v);
const only = (obj: Record<string, unknown>, names: readonly string[]) => Object.keys(obj).every(name => names.includes(name));

export function validateTriageConfig(config: Config): TriageConfig {
  const bad = (): never => { throw new Error('Invalid issue triage configuration; check the authorized target, App, evidence, worker and exact policy'); };
  const value = record(config.triage);
  const repo = config.repos?.[0];
  if (!value || !repo || config.repos.length !== 1 || config.pilot !== undefined || config.publish === true ||
      !/^[a-z\d](?:[a-z\d-]{0,38})\/[a-z\d_.-]{1,100}$/i.test(repo.slug) || ['.', '..'].includes(repo.slug.split('/')[1]!) ||
      !withoutCredentials(repo.slug) || (repo.enabled !== undefined && (repo.enabled.length !== 1 || repo.enabled[0] !== 'issue')) ||
      !only(value, ['repositoryId', 'app', 'startAt', 'commit', 'evidence', 'policy', 'worker', 'effects', 'history'])) return bad();
  const app = record(value.app), policy = record(value.policy), worker = record(value.worker);
  const effects = value.effects === undefined ? { labels: false, reply: false } : record(value.effects);
  const token = app?.auth === 'token';
  const repositoryId = id(value.repositoryId), startAt = utc(value.startAt);
  if (!repositoryId || !startAt || Date.parse(startAt) > Date.now() || typeof value.commit !== 'string' || !sha.test(value.commit) ||
      !app || !only(app, token ? ['auth', 'botId', 'botLogin'] : ['id', 'installationId', 'botId', 'botLogin']) ||
      (!token && (!id(app.id) || !id(app.installationId))) || !id(app.botId) || typeof app.botLogin !== 'string' ||
      !(token ? /^[a-z\d](?:[a-z\d-]{0,38})$/i : /^[a-z\d][a-z\d-]{0,79}\[bot\]$/).test(app.botLogin) ||
      !effects || !only(effects, ['labels', 'reply']) || typeof effects.labels !== 'boolean' || typeof effects.reply !== 'boolean' ||
      !policy || !only(policy, ['version', 'labels', 'holdLabels', 'allowReply']) || !opaque(policy.version) ||
      typeof policy.allowReply !== 'boolean' || (effects.reply && !policy.allowReply) ||
      !worker || !only(worker, ['origin', 'route']) || !opaque(worker.route) || typeof worker.origin !== 'string' || !withoutCredentials(worker.origin)) return bad();
  let url: URL;
  try { url = new URL(worker.origin); } catch { return bad(); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/' || url.origin.length > 300) return bad();
  const rawLabels = record(policy.labels);
  if (!rawLabels || !only(rawLabels, groups) || !Array.isArray(policy.holdLabels) || policy.holdLabels.length > 20 || !policy.holdLabels.every(label)) return bad();
  const labels: TriageConfig['policy']['labels'] = { type: [], area: [], priority: [], platform: [] };
  const names = new Set<string>();
  for (const group of groups) {
    const values = rawLabels[group];
    if (!Array.isArray(values) || values.length > 20 || !values.every(label)) return bad();
    for (const name of values) {
      if (names.has(name.toLowerCase())) return bad();
      names.add(name.toLowerCase());
      labels[group].push(name);
    }
  }
  if (policy.holdLabels.some(name => names.has(name.toLowerCase())) ||
      new Set(policy.holdLabels.map(name => name.toLowerCase())).size !== policy.holdLabels.length ||
      ((effects.labels || effects.reply) && !policy.holdLabels.length) || (effects.labels && !names.size)) return bad();
  if (!Array.isArray(value.evidence) || !value.evidence.length || value.evidence.length > 12) return bad();
  const evidence: TriageConfig['evidence'] = [];
  for (const raw of value.evidence) {
    const e = record(raw);
    if (!e || !only(e, ['path', 'startLine', 'endLine']) || !pathsafe(e.path) || typeof e.startLine !== 'number' ||
        !Number.isSafeInteger(e.startLine) || e.startLine < 1 || e.startLine > 10_000_000 || typeof e.endLine !== 'number' ||
        !Number.isSafeInteger(e.endLine) || e.endLine < e.startLine || e.endLine - e.startLine > 40) return bad();
    evidence.push({ path: e.path, startLine: e.startLine, endLine: e.endLine });
  }
  let history: TriageHistoryConfig | undefined;
  if (value.history !== undefined) {
    const input = record(value.history), historyApp = record(input?.app);
    if (!input || !only(input, ['repositoryId', 'repositorySlug', 'app', 'review']) || id(input.repositoryId) !== repositoryId ||
        input.repositorySlug !== repo.slug || (token ? input.app !== undefined : !historyApp || !only(historyApp, ['id', 'installationId']))) return bad();
    const appId = id(historyApp?.id), installationId = id(historyApp?.installationId);
    if (!token && (!appId || !installationId || appId === id(app.id) || installationId === id(app.installationId))) return bad();
    const review = input.review;
    if (review !== undefined && review !== 'report' && review !== 'publish') return bad();
    if (review === 'publish' && (!effects.labels || !effects.reply || !policy.allowReply)) return bad();
    history = { repositoryId, repositorySlug: repo.slug, ...(appId && installationId ? { app: { id: appId, installationId } } : {}), ...(review ? { review } : {}) };
  }
  const actor = { botId: id(app.botId)!, botLogin: app.botLogin };
  return { repositoryId, app: token ? { auth: 'token', ...actor } : { id: id(app.id)!, installationId: id(app.installationId)!, ...actor },
    startAt, commit: value.commit, evidence, policy: { version: policy.version, labels, holdLabels: [...policy.holdLabels], allowReply: policy.allowReply },
    worker: { origin: url.origin, route: worker.route }, effects: { labels: effects.labels, reply: effects.reply }, ...(history ? { history } : {}) };
}

export function triageScope(config: Config, triage: TriageConfig): string {
  // History is an independent read capability, not a new identity for Issue #1 cases or effects.
  const { history: _history, ...issueTriage } = triage;
  return hashTriage(['issue-triage-v1', config.repos[0]!.slug.toLowerCase(), issueTriage]);
}
