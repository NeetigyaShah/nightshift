import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { groups, hashTriage, id, record, sha, utc, type TriageConfig } from './issue-triage-config.ts';
import { TriageFault } from './issue-triage-http.ts';
import type { IssueGitHub } from './issue-triage-github.ts';
import type { Excerpt, IssueTriagePacket } from './issue-triage.ts';
import { withoutCredentials } from './triage-model.ts';

export type IssueView = {
  number: number; url: string; revision: string; updatedAt: string; title: string; body: string;
  state: 'open' | 'closed'; locked: boolean; labels: string[]; bot: boolean;
};
// Fixed path: a writable PATH entry must not be able to substitute git.
export const trustedGit = process.platform === 'win32' ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git';
export const overlapMs = 10 * 60_000;
export const settlingMs = 30_000;
const controls = /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/;

export function decodeIssue(raw: unknown, slug: string, config: TriageConfig): IssueView | undefined {
  const value = record(raw);
  if (value && Object.hasOwn(value, 'pull_request')) return;
  const author = record(value?.user), updatedAt = utc(value?.updated_at);
  if (!value || !id(value.id) || !id(value.number) || typeof value.number !== 'number' || !updatedAt ||
      value.html_url !== `https://github.com/${slug}/issues/${value.number}` || !author || !id(author.id) || typeof author.type !== 'string' ||
      typeof value.title !== 'string' || (typeof value.body !== 'string' && value.body !== null) ||
      (value.state !== 'open' && value.state !== 'closed') || typeof value.locked !== 'boolean' || !Array.isArray(value.labels)) {
    throw new TriageFault('unverifiable-issue-snapshot');
  }
  const labels = value.labels.map(item => record(item)?.name);
  if (labels.some(name => typeof name !== 'string')) throw new TriageFault('unverifiable-issue-labels');
  // Timestamps, label edits and comments do not define an issue-content revision.
  const title = value.title, body = value.body ?? '';
  return { number: value.number, url: value.html_url, updatedAt, title, body, state: value.state, locked: value.locked,
    revision: hashTriage([config.repositoryId, value.number, value.id, title, body, value.state, value.locked]),
    // A token owner also files real issues, so only their App bot counterpart is excluded by identity.
    labels: labels as string[], bot: (config.app.auth !== 'token' && id(author.id) === config.app.botId) || author.type === 'Bot' };
}

export function freezeIssue(issue: IssueView, slug: string, config: TriageConfig, excerpts: Excerpt[]): IssueTriagePacket | null {
  const title = issue.title.trim(), body = issue.body.replaceAll('\r\n', '\n');
  if (issue.state !== 'open' || issue.locked || !title || title.length > 240 || body.length > 4000 ||
      /[\n\t]/.test(title) || controls.test(title) || controls.test(body) || !withoutCredentials(title) || !withoutCredentials(body)) return null;
  const { version, labels, allowReply } = config.policy;
  return { version: 1, repository: { id: config.repositoryId, slug },
    issue: { number: issue.number, url: issue.url, revision: issue.revision, title, body }, commit: config.commit,
    excerpts, policy: { version, labels, allowReply }, providerRoute: config.worker.route };
}

export async function checkLabelPolicy(remote: Pick<IssueGitHub, 'labels'>, config: TriageConfig): Promise<void> {
  const rows = await remote.labels();
  const names = rows.map(row => record(row)?.name);
  if (names.some(name => typeof name !== 'string') ||
      [...groups.flatMap(group => config.policy.labels[group]), ...config.policy.holdLabels].some(name => !names.includes(name))) {
    throw new TriageFault('unknown-policy-label');
  }
}

export async function readPinnedExcerpts(remote: Pick<IssueGitHub, 'git'>, settings: TriageConfig): Promise<Excerpt[]> {
  const bad = () => new TriageFault('pinned-evidence-unavailable');
  const commit = record(await remote.git('commits', settings.commit));
  const root = record(commit?.tree)?.sha;
  if (!commit || commit.sha !== settings.commit || typeof root !== 'string' || !sha.test(root)) throw bad();
  const trees = new Map<string, unknown[]>();
  const blobs = new Map<string, string[]>();
  const excerpts: Excerpt[] = [];
  for (const source of settings.evidence) {
    const parts = source.path.split('/');
    let current = root;
    for (const [index, part] of parts.entries()) {
      let tree = trees.get(current);
      if (!tree) {
        const response = record(await remote.git('trees', current));
        if (!response || response.sha !== current || response.truncated !== false || !Array.isArray(response.tree)) throw bad();
        tree = response.tree;
        trees.set(current, tree);
      }
      const matches = tree.map(record).filter(entry => entry?.path === part);
      const entry = matches[0], last = index === parts.length - 1;
      if (matches.length !== 1 || !entry || typeof entry.sha !== 'string' || !sha.test(entry.sha) ||
          (last ? entry.type !== 'blob' || !['100644', '100755'].includes(String(entry.mode)) : entry.type !== 'tree' || entry.mode !== '040000')) throw bad();
      current = entry.sha;
    }
    let lines = blobs.get(current);
    if (!lines) {
      const blob = record(await remote.git('blobs', current));
      if (!blob || blob.sha !== current || blob.encoding !== 'base64' || typeof blob.content !== 'string' ||
          typeof blob.size !== 'number' || !Number.isSafeInteger(blob.size) || blob.size < 1 || blob.size > 65_536 ||
          blob.content.length > 100_000 || !/^[A-Za-z0-9+/=\r\n]+$/.test(blob.content)) throw bad();
      const bytes = Buffer.from(blob.content, 'base64');
      // Use Git's own object format and collision checks, never a security digest or a checkout's filters.
      const objectId = spawnSync(trustedGit, ['hash-object', '--no-filters', '--stdin'], {
        input: bytes, encoding: 'utf8', timeout: 5_000, cwd: tmpdir(),
        env: { SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CEILING_DIRECTORIES: tmpdir() },
      });
      if (bytes.length !== blob.size || objectId.status !== 0 || objectId.stdout.trim() !== current) throw bad();
      try { lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split(/\r?\n/); }
      catch { throw bad(); }
      blobs.set(current, lines);
    }
    if (source.endLine > lines.length) throw bad();
    const text = lines.slice(source.startLine - 1, source.endLine).join('\n');
    if (!text.trim() || text.length > 2000 || controls.test(text) || !withoutCredentials(text)) throw bad();
    excerpts.push({ id: `E${excerpts.length + 1}`, path: source.path, startLine: source.startLine, text });
  }
  return excerpts;
}
