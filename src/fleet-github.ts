import { createHash } from 'node:crypto';
import { requestJson } from './issue-triage-http.ts';
import { pilotCaseId } from './store.ts';

/**
 * Read-only GitHub view for the fleet scheduler. GET requests only, against api.github.com,
 * bounded in size and time, redirects refused. Anything malformed or ambiguous throws so the
 * caller keeps the lifecycle slot; only exact, verified terminal states return 'merged'/'closed'.
 */
export type PrState = 'merged' | 'closed' | 'conflict' | 'pending' | 'mergeable';

const origin = 'https://api.github.com';
const maxBytes = 1024 * 1024;
const sha40 = /^[0-9a-f]{40}$/;
const slugPattern = /^(?!\.{1,2}\/)(?!.*\/\.{1,2}$)[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const branchPattern = /^[\w.-]+(?:\/[\w.-]+)*$/;
const botPattern = /^[A-Za-z0-9-]+\[bot\]$/;
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
function fail(reason: string): never { throw new Error(`fleet-github: ${reason}`); }
const obj = (v: unknown, what: string): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : fail(`malformed ${what}`);
const same = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const encodePath = (value: string) => value.split('/').map(encodeURIComponent).join('/');
const okBranch = (b: string) => typeof b === 'string' && b.length <= 255 && branchPattern.test(b) && !b.includes('..');

export interface FleetGitHub {
  base(repo: string, branch: string): Promise<string>;
  inspect(repo: string, branch: string, issue: number, pr: number, head: string): Promise<PrState>;
  /** Unique verified bot PR number for this case after an interrupted publication, or undefined when none exists. */
  recover(repo: string, branch: string, issue: number, head: string): Promise<number | undefined>;
}

export function fleetGitHub(env: NodeJS.ProcessEnv = process.env, fetcher: typeof fetch = fetch): FleetGitHub {
  const token = env.GH_TOKEN;
  if (!token || !/^[A-Za-z0-9_.-]{1,8192}$/.test(token)) fail('GH_TOKEN unavailable or malformed');
  const get = async (path: string): Promise<Record<string, unknown>> =>
    obj(await requestJson(fetcher, origin, path, token!, { github: true, max: maxBytes }), path);

  async function repository(repo: string) {
    if (!slugPattern.test(repo)) fail('invalid repository');
    const info = await get(`/repos/${repo}`);
    if (!same(info.full_name, repo)) fail('repository identity mismatch');
    if (info.fork !== true) fail('repository is not a fork');
    if (info.archived !== false) fail('repository is archived or state unknown');
    if (typeof info.default_branch !== 'string' || !okBranch(info.default_branch)) fail('invalid default branch');
    return { info, defaultBranch: info.default_branch, repo: info.full_name as string };
  }

  // Same derivation as publisher.ts: scope is [configured slug, case id]; the branch embeds the bot id.
  async function identity(repo: string, branch: string, issue: number, head: string) {
    const botLogin = env.NIGHTCREW_GITHUB_BOT_LOGIN;
    if (!botLogin || !botPattern.test(botLogin)) fail('trusted bot login unavailable');
    if (!Number.isSafeInteger(issue) || issue < 1) fail('invalid issue number');
    if (!sha40.test(head) || !okBranch(branch)) fail('invalid head or branch');
    const bot = await get(`/users/${encodeURIComponent(botLogin!)}`);
    if (bot.login !== botLogin || bot.type !== 'Bot' || !Number.isSafeInteger(bot.id)) fail('bot identity mismatch');
    const { defaultBranch, repo: slug } = await repository(repo);
    if (branch !== defaultBranch) fail('base branch is not the default branch');
    const scope = JSON.stringify([repo, pilotCaseId(repo, issue)]);
    return { botLogin: botLogin!, bot, defaultBranch, slug,
      expectedBranch: `nightcrew/${bot.id}/${digest(scope).slice(0, 32)}`, marker: `<!-- nightcrew:${digest(scope)} -->` };
  }

  const client: FleetGitHub = {
    async base(repo: string, branch: string): Promise<string> {
      if (!okBranch(branch)) fail('invalid branch');
      const { info, defaultBranch } = await repository(repo);
      if (defaultBranch !== branch) fail('branch is not the default branch');
      if (obj(info.permissions, 'permissions').push !== true) fail('push permission unavailable');
      const head = await get(`/repos/${repo}/branches/${encodePath(branch)}`);
      const commit = obj(head.commit, 'branch commit');
      if (head.name !== branch || typeof commit.sha !== 'string' || !sha40.test(commit.sha)) fail('malformed branch head');
      return commit.sha;
    },

    async inspect(repo: string, branch: string, issue: number, pr: number, head: string): Promise<PrState> {
      if (!Number.isSafeInteger(pr) || pr < 1) fail('invalid pull request number');
      const { botLogin, bot, defaultBranch, slug, expectedBranch, marker } = await identity(repo, branch, issue, head);

      const readPull = async () => {
        const p = await get(`/repos/${repo}/pulls/${pr}`);
        const user = obj(p.user, 'pull author'), h = obj(p.head, 'pull head'), b = obj(p.base, 'pull base');
        const headRepo = obj(h.repo, 'head repository'), baseRepo = obj(b.repo, 'base repository');
        if (p.number !== pr || user.id !== bot.id || user.login !== botLogin) fail('pull request not authored by the bot');
        if (typeof p.body !== 'string' || !p.body.includes(marker)) fail('pull request marker missing');
        if (!same(headRepo.full_name, slug) || !same(baseRepo.full_name, slug)) fail('pull request is not same-repository');
        if (h.ref !== expectedBranch || b.ref !== defaultBranch) fail('pull request head or base drifted');
        if (h.sha !== head) fail('pull request head sha drifted');
        if (p.state !== 'open' && p.state !== 'closed') fail('malformed pull state');
        if (typeof p.merged !== 'boolean' || typeof p.draft !== 'boolean') fail('malformed pull flags');
        return p;
      };

      const p = await readPull();
      if (p.state === 'closed') {
        const mergedAt = p.merged_at;
        if (p.merged) {
          if (typeof mergedAt !== 'string' || !Number.isFinite(Date.parse(mergedAt)) ||
              typeof p.merge_commit_sha !== 'string' || !sha40.test(p.merge_commit_sha)) fail('inconsistent merged pull request');
          return 'merged';
        }
        if (mergedAt !== null) fail('inconsistent closed pull request');
        return 'closed';
      }
      if (p.merged || p.merged_at !== null && p.merged_at !== undefined) fail('inconsistent open pull request');
      if (p.mergeable === false || p.mergeable_state === 'dirty') return 'conflict';
      if (p.draft) return 'pending';
      if (typeof p.mergeable_state !== 'string') fail('malformed merge state');

      const runs = await get(`/repos/${repo}/commits/${head}/check-runs?per_page=100&filter=latest`);
      const status = await get(`/repos/${repo}/commits/${head}/status?per_page=100`);
      if (!Array.isArray(runs.check_runs) || !Number.isSafeInteger(runs.total_count) || (runs.total_count as number) > 100 ||
          (runs.check_runs as unknown[]).length !== runs.total_count) fail('check runs incomplete or malformed');
      if (!Array.isArray(status.statuses) || !Number.isSafeInteger(status.total_count) || (status.total_count as number) > 100 ||
          status.statuses.length !== status.total_count || status.sha !== head ||
          !['success', 'pending', 'failure', 'error'].includes(status.state as string)) fail('commit status incomplete or malformed');
      let wait = false, sonar = false;
      for (const raw of runs.check_runs as unknown[]) {
        const c = obj(raw, 'check run');
        if (typeof c.name !== 'string' || c.head_sha !== head) fail('check run does not belong to head');
        if (c.status !== 'completed') { wait = true; if (/sonar/i.test(c.name)) sonar = false; continue; }
        const good = c.conclusion === 'success' || c.conclusion === 'neutral' || c.conclusion === 'skipped';
        if (typeof c.conclusion !== 'string') fail('malformed check conclusion');
        if (!good) return 'pending';
        if (/sonar/i.test(c.name)) { if (c.conclusion !== 'success') return 'pending'; sonar = true; }
      }
      const latest = new Map<string, string>();
      for (const raw of status.statuses as unknown[]) {
        const s = obj(raw, 'status');
        if (typeof s.context !== 'string' || typeof s.state !== 'string') fail('malformed status');
        if (!latest.has(s.context)) latest.set(s.context, s.state);
      }
      for (const [context, state] of latest) {
        if (state !== 'success') return 'pending';
        if (/sonar/i.test(context)) sonar = true;
      }
      // With no commit statuses GitHub reports a combined 'pending'; checks alone then decide.
      if (wait || !sonar || (latest.size > 0 && status.state !== 'success')) return 'pending';
      if (p.mergeable !== true || p.mergeable_state !== 'clean') return 'pending';
      // The head must not move between reading the pull request and its checks.
      const again = await readPull();
      if (again.state !== 'open' || again.merged || again.draft || again.mergeable !== true || again.mergeable_state !== 'clean') return 'pending';
      return 'mergeable';
    },

    async recover(repo: string, branch: string, issue: number, head: string): Promise<number | undefined> {
      const { expectedBranch } = await identity(repo, branch, issue, head);
      const owner = repo.split('/')[0]!;
      const rows = await requestJson(fetcher, origin,
        `/repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${expectedBranch}`)}&per_page=2`, token!, { github: true, max: maxBytes });
      if (!Array.isArray(rows)) fail('malformed pull listing');
      const list = rows as unknown[];
      if (list.length > 1) fail('ambiguous pull requests for deterministic bot branch');
      if (list.length === 0) return undefined;
      const number = obj(list[0], 'listed pull request').number;
      if (!Number.isSafeInteger(number) || (number as number) < 1) fail('malformed listed pull request');
      // Full identity, marker, repository, base, head and terminal-state verification.
      await client.inspect(repo, branch, issue, number as number, head);
      return number as number;
    },
  };
  return client;
}
