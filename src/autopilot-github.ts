import { record } from './issue-triage-config.ts';

export type Issue = { number: number; title: string; body: string; labels: string[]; authorId: number };
export type SonarGate = 'passed' | 'failed' | 'waiting';
/** Every GitHub action the autopilot can take. There is deliberately no merge, close or delete. */
export type AutopilotGitHub = {
  issues(): Promise<Issue[]>;
  labels(): Promise<string[]>;
  createLabel(name: string): Promise<void>;
  addLabels(issue: number, labels: string[]): Promise<void>;
  comment(issue: number, body: string): Promise<void>;
  openPull(input: { branch: string; base: string; title: string; body: string }): Promise<{ number: number; url: string }>;
  updatePull(number: number, body: string): Promise<void>;
  pullState(number: number): Promise<{ open: boolean; head: string; draft: boolean }>;
  markReady(number: number): Promise<void>;
  sonarGate(sha: string): Promise<SonarGate>;
};

export function autopilotGitHub(repo: string, token: string, fetcher: typeof fetch = fetch): AutopilotGitHub {
  const call = async (path: string, method = 'GET', body?: object): Promise<unknown> => {
    const response = await fetcher(`https://api.github.com${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`GitHub ${response.status} for ${method} ${path.split('?')[0]}`); }
    return response.json();
  };
  const at = `/repos/${repo}`;
  const names = (value: unknown) => Array.isArray(value) ? value.map(entry => record(entry)?.name).filter((name): name is string => typeof name === 'string') : [];
  const pages = async (path: string) => {
    const all: Record<string, unknown>[] = [];
    for (let page = 1; page <= 30; page++) {
      const rows = await call(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      if (!Array.isArray(rows)) throw new Error('GitHub returned an unexpected list');
      all.push(...rows.map(record).filter(row => row !== undefined));
      if (rows.length < 100) break;
    }
    return all;
  };
  const pull = async (number: number) => {
    const value = record(await call(`${at}/pulls/${number}`));
    if (!value) throw new Error('GitHub returned an unexpected pull request');
    return value;
  };
  return {
    async issues() {
      return (await pages(`${at}/issues?state=open&sort=created&direction=asc`)).filter(row => !row.pull_request).map(row => ({
        number: Number(row.number), title: String(row.title), body: String(row.body ?? ''), labels: names(row.labels), authorId: Number(record(row.user)?.id) }));
    },
    labels: async () => names(await pages(`${at}/labels`)),
    async createLabel(name) { await call(`${at}/labels`, 'POST', { name, color: 'c5def5' }); },
    async addLabels(issue, labels) { await call(`${at}/issues/${issue}/labels`, 'POST', { labels }); },
    async comment(issue, body) { await call(`${at}/issues/${issue}/comments`, 'POST', { body }); },
    async openPull({ branch, base, title, body }) {
      const owner = repo.split('/')[0];
      const existing = await call(`${at}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`);
      const value = record(Array.isArray(existing) && existing.length ? existing[0] : await call(`${at}/pulls`, 'POST', { head: branch, base, title, body, draft: true }));
      if (!value || typeof value.html_url !== 'string') throw new Error('GitHub did not return the pull request');
      return { number: Number(value.number), url: value.html_url };
    },
    async updatePull(number, body) { await call(`${at}/pulls/${number}`, 'PATCH', { body }); },
    async pullState(number) {
      const value = await pull(number);
      return { open: value.state === 'open', head: String(record(value.head)?.sha), draft: value.draft === true };
    },
    async markReady(number) {
      const reply = record(await call('/graphql', 'POST', { query: 'mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{isDraft}}}',
        variables: { id: (await pull(number)).node_id } }));
      if (reply?.errors) throw new Error('GitHub refused to mark the pull request ready');
    },
    async sonarGate(sha) {
      const runs = record(await call(`${at}/commits/${sha}/check-runs?per_page=100&filter=latest`))?.check_runs;
      const sonar = (Array.isArray(runs) ? runs.map(record) : []).filter(run => /^sonar(qube)?cloud$/.test(String(record(run?.app)?.slug)));
      if (!sonar.length || sonar.some(run => run?.status !== 'completed')) return 'waiting';
      return sonar.every(run => run?.conclusion === 'success') ? 'passed' : 'failed';
    },
  };
}

export type SonarFinding = { rule: string; path: string; line?: number; message: string };
/** Open findings of one pull request, so a failed quality gate can go back to Tirion for a fix. */
export async function sonarFindings(options: { host: string; project: string; token: string }, pullRequest: number, fetcher: typeof fetch = fetch): Promise<SonarFinding[]> {
  const url = new URL('/api/issues/search', options.host);
  url.search = new URLSearchParams({ componentKeys: options.project, pullRequest: String(pullRequest), resolved: 'false', ps: '50' }).toString();
  const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(30_000), headers: { authorization: `Bearer ${options.token}` } });
  if (!response.ok) { await response.body?.cancel(); throw new Error(`SonarQube ${response.status} for issues`); }
  const issues = record(await response.json())?.issues;
  return (Array.isArray(issues) ? issues.map(record) : []).filter(row => row !== undefined).map(row => ({ rule: String(row.rule),
    path: String(row.component).split(':').slice(1).join(':'), ...(Number.isSafeInteger(row.line) ? { line: Number(row.line) } : {}), message: String(row.message) }));
}
