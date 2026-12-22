import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, realpath, lstat, unlink } from 'node:fs/promises';
import { resolve, relative, isAbsolute, join } from 'node:path';
import type { Config, RepoConfig, Signal, Assessment, Repair, Verification, PublishResult } from './types.ts';
import { decideSonarRemediation, type EvidencePacket, type TrustedScope } from './sonar-remediation-evidence.ts';
import { step, type StepName } from './workflow-log.ts';

type Receipt = { scope: string; effects: Record<string, { state: 'pending' | 'done'; value?: unknown }> };
const sha = /^[0-9a-f]{40}$/;
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
// Shared with the read-only fleet view so both always look for the same branch and marker.
export const publicationScope = (slug: string, subject: unknown) => JSON.stringify([slug, subject]);
export const publicationMarker = (scope: string) => `<!-- nightcrew:${digest(scope)} -->`;
export const publicationBranch = (scope: string, botId: number) => `nightcrew/${botId}/${digest(scope).slice(0, 32)}`;
/** An App bot, or the owner of a fine-grained personal token. Exactly one may be configured. */
export function publishingActor(env: NodeJS.ProcessEnv): { login: string; type: 'Bot' | 'User' } | undefined {
  const bot = env.NIGHTCREW_GITHUB_BOT_LOGIN?.trim(), user = env.NIGHTCREW_GITHUB_USER_LOGIN?.trim();
  if (!bot && !user) return;
  if (bot && user || bot && !/^[A-Za-z0-9-]+\[bot\]$/.test(bot) || user && !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(user) ||
      user && !/^github_pat_[A-Za-z0-9_]{20,500}$/.test(env.GH_TOKEN ?? '')) throw new Error('Configure one publishing identity: an App bot, or a user login with a fine-grained token');
  return bot ? { login: bot, type: 'Bot' } : { login: user!, type: 'User' };
}
const safeText = (s: string) => s.replace(/<!--[\s\S]*?-->/g, '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/@/g, '@\u200b').replace(/https?:\/\/\S+|\b(?:gh[pousr]_[\w]+|github_pat_[\w]+)\b/g, '[redacted]').slice(0, 1500);
const activePublications = new Set<string>();
const evidenceRef = /^sha256:[a-f0-9]{64}$/;
const hasText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

// Prose and paths are data, not Markdown, mentions, or links. Only render bounded
// excerpts from assessment/independent review, never raw logs or signal.detail.
function publicationText(value: string, secrets: (string | undefined)[], limit = 400): string {
  for (const secret of secrets) if (secret) value = value.split(secret).join('[redacted]');
  return value.replace(/\b(?:https?|ftp):\/\/\S+|\bwww\.\S+/gi, '[redacted URL]')
    .replace(/\b(?:authorization\s*[:=]\s*(?:bearer|basic)\s+|(?:password|token|api[_-]?key)\s*[:=]\s*)\S+/gi, '[redacted credential]')
    .replace(/\b(?:gh[pousr]_[\w]+|github_pat_[\w]+)\b/g, '[redacted]')
    .replace(/<!--|-->/g, '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/@/g, '@\u200b').trim().slice(0, limit);
}

type RemediationAnchor = Readonly<{
  caseId: string; signalId: string; findingKey: string; findingVersion: string;
  repository: string; sonarUrl: string; project: string;
  baseBranch: string; base: string; branch: string; candidate: string;
  taskId: string; analysisId: string;
}>;

export type PublisherCapabilities = {
  command: typeof runPublisherCommand;
  fetch: typeof fetch;
  env: NodeJS.ProcessEnv;
  syncDirectory: (dir: string) => Promise<void>;
  // Trusted in-process only. Authenticate the instance at sonarUrl and obtain
  // normalized receipts and independently pinned scope, not signal/model claims.
  approveScan?: (anchor: Omit<RemediationAnchor, 'taskId' | 'analysisId'>) => boolean;
  remediation?: (anchor: RemediationAnchor) => Promise<{ scope: TrustedScope; evidence: EvidencePacket } | undefined>;
};
class PublicationFault extends Error {}
function requireThat(ok: unknown, reason: string): asserts ok { if (!ok) throw new PublicationFault(reason); }
function inside(root: string, path: string) { const r = relative(root, path); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); }

/** Commands are fixed argv vectors, never shell source. Output is private and bounded. */
export function runPublisherCommand(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs = 60_000): Promise<string> {
  return new Promise((yes, no) => {
    const child = spawn(file, args, { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let size = 0; let failed = false;
    const timer = setTimeout(() => { failed = true; child.kill('SIGKILL'); no(new Error('Publisher command timed out; outcome must be reconciled')); }, timeoutMs);
    child.stdout.on('data', (b: Buffer) => { size += b.length; if (size > 8_000_000) { failed = true; child.kill('SIGKILL'); no(new Error('Publisher command output exceeded limit')); } else out += b.toString(); });
    child.stderr.on('data', () => { /* Never log remote bodies or credential-bearing diagnostics. */ });
    child.on('error', () => { clearTimeout(timer); no(new Error('Publisher capability unavailable')); });
    child.on('close', code => { clearTimeout(timer); if (!failed) code === 0 ? yes(out.trim()) : no(new Error('Publisher command failed; reconcile before retry')); });
  });
}

export function publisherCapabilities(): PublisherCapabilities {
  return { command: runPublisherCommand, fetch: globalThis.fetch, env: process.env,
    syncDirectory: async dir => { const d = await open(dir, 'r'); try { await d.sync(); } finally { await d.close(); } } };
}

export async function publish(config: Config, repo: RepoConfig, signal: Signal, assessment: Assessment, caseId: string, assertOwned: () => void, repair?: Repair, verification?: Verification, capabilities = publisherCapabilities(), beforeWrite?: () => Promise<void>): Promise<PublishResult> {
  const blocked = (reason: string): PublishResult => ({ status: 'blocked', reason });
  if (config.pilot) { step('publisher-gates', 'skipped', signal.issue); return { status: 'recorded', reason: 'Pilot is NO PUBLISH; no remote effects' }; }
  const { command, env, syncDirectory } = capabilities;
  if (config.publish !== true) { step('publisher-gates', 'skipped', signal.issue); return { status: 'recorded', reason: `Publication disabled; ${assessment.disposition} recorded without writes` }; }
  if (!config.repos.includes(repo) || signal.repo !== repo.slug || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo.slug) || !caseId || caseId.length > 512) { step('publisher-gates', 'blocked', signal.issue); return blocked('Repository or case is outside trusted configuration'); }
  if (assessment.disposition === 'report-only') { step('publisher-gates', 'skipped', signal.issue); return { status: 'recorded', reason: 'Report-only assessment; no remote effects' }; }
  let lock: Awaited<ReturnType<typeof open>> | undefined;
  let mutexKey: string | undefined;
  try {
    const ownerCheck = assertOwned;
    const authorizedRepo = repo;
    const authorizedCase = caseId;
    const authorizedSlug = repo.slug;
    const authorizedState = resolve(config.stateDir);
    const authorizedPath = resolve(repo.path);
    assertOwned = () => {
      ownerCheck();
      requireThat(!config.pilot && config.publish === true && config.repos.includes(authorizedRepo) && repo.slug === authorizedSlug && signal.repo === authorizedSlug && caseId === authorizedCase && resolve(config.stateDir) === authorizedState && resolve(repo.path) === authorizedPath, 'Publication authority changed');
    };
    assertOwned();
    // No credential discovery or remote requests until repair authority is complete.
    let executable: string | undefined;
    let sonarRepair: { read: NonNullable<PublisherCapabilities['remediation']>; findingKey: string; findingVersion: string; signalId: string } | undefined;
    if (assessment.disposition === 'repair') {
      requireThat(repair && verification?.passed === true && verification.evidence.length > 0 && assessment.evidence.length > 0 && repo.checks?.length, 'Passing independent verification and suite evidence required');
      requireThat(sha.test(repair.sha) && sha.test(repair.base) && repair.sha !== repair.base && verification.evidence.some(e => e.includes(repair.sha)) && verification.evidence.some(e => e.includes(repair.base)), 'Verification must identify exact distinct candidate and base');
      const acceptance = assessment.acceptance;
      requireThat(acceptance?.base === repair.base && [acceptance.scenario, acceptance.expected, acceptance.observed, assessment.rootCause].every(hasText) &&
        acceptance.expected.trim() !== acceptance.observed.trim() && assessment.evidence.some(hasText), 'Pinned reproduction and evidenced root cause required');
      const vortex = repair.vortex;
      if (vortex) requireThat(vortex.candidate === repair.sha && vortex.status === 'passed' && vortex.project === repo.sonarProject &&
        /^[a-f0-9]{64}$/.test(vortex.diffSha256) && 'evidenceRef' in vortex && typeof vortex.evidenceRef === 'string' && evidenceRef.test(vortex.evidenceRef), 'Invalid candidate-bound Vortex receipt');
      requireThat(!signal.base || signal.base === repair.base, 'Signal base mismatch');
      requireThat(signal.kind !== 'pull-request' || repo.allowPrRepairs === true, 'Pull request repairs disabled');
      if (signal.kind === 'sonar') {
        const read = capabilities.remediation;
        requireThat(typeof read === 'function', 'Trusted Sonar remediation reader required');
        // The delivery id is opaque. Only an explicit normalized key/version can
        // pin the finding inspected before the repair; legacy discovery lacks it.
        const { key, version } = signal.data ?? {};
        requireThat(typeof key === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(key) &&
          typeof version === 'string' && /^[a-f0-9]{64}$/.test(version) && version !== '0'.repeat(64), 'Sonar signal must pin a finding key and version');
        sonarRepair = { read, findingKey: key, findingVersion: version, signalId: signal.id };
      }
      requireThat(config.scan && config.sonarUrl && repo.sonarProject, 'Trusted scanner configuration required');
      const url = new URL(config.sonarUrl);
      requireThat(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash, 'Trusted HTTPS Sonar URL required');
      requireThat(env.SONAR_TOKEN && !/[\r\n]/.test(env.SONAR_TOKEN), 'Sonar token required');
      requireThat(isAbsolute(config.scan.file), 'Absolute operator scanner required');
      executable = await realpath(config.scan.file);
      requireThat(!inside(await realpath(repair.worktree), executable) && !inside(await realpath(repo.path), executable), 'Candidate-owned scanner rejected');
      requireThat(!/(?:^|[\\/])(?:node|nodejs|npm|npx|python[\d.]*|ruby|bash|sh|cmd|powershell|pwsh)(?:\.exe)?$/i.test(executable), 'General interpreter scanner rejected');
      requireThat(!config.scan.args.some(a => /sonar\.(?:token|login|password|scanner\.metadataFilePath|projectBaseDir|host\.url|projectKey|branch\.name|scm\.revision|working\.directory)\s*=/i.test(a)), 'Scanner identity overrides rejected');
    }
    step('publisher-gates', 'confirmed', signal.issue);
    requireThat(env.GH_TOKEN && !/[\r\n]/.test(env.GH_TOKEN), 'Explicit GitHub token required');
    const root = await realpath(repo.path);
    const stateRoot = resolve(config.stateDir);
    requireThat(!inside(root, stateRoot), 'Publisher state must be outside the target checkout');
    const scope = publicationScope(repo.slug, assessment.disposition === 'duplicate' || assessment.disposition === 'already-fixed' ? [signal.issue, assessment.disposition, assessment.canonicalIssue ?? assessment.fixRef] : caseId);
    const dir = join(stateRoot, 'publisher');
    assertOwned(); await mkdir(dir, { recursive: true, mode: 0o700 });
    const name = join(dir, digest(scope));
    // The runner's fenced lease is authoritative; the mutex also excludes same-process reentry.
    if (activePublications.has(name)) return blocked('Publication already active in this process');
    activePublications.add(name); mutexKey = name;
    assertOwned();
    try { lock = await open(`${name}.lock`, 'wx', 0o600); }
    catch (error) {
      requireThat((error as NodeJS.ErrnoException).code === 'EEXIST', 'Publication lock unavailable');
      const owner = JSON.parse(await readFile(`${name}.lock`, 'utf8'));
      requireThat(Number.isSafeInteger(owner.pid) && owner.pid > 0, 'Ambiguous lock owner; recovery blocked');
      let absent = false;
      try { process.kill(owner.pid, 0); } catch (e) { absent = (e as NodeJS.ErrnoException).code === 'ESRCH'; }
      requireThat(absent, 'Prior publication owner exists or cannot be inspected');
      assertOwned(); // Recovery is safe only under the runner's exclusive fenced lease.
      await unlink(`${name}.lock`);
      lock = await open(`${name}.lock`, 'wx', 0o600);
    }
    await lock.writeFile(JSON.stringify({ pid: process.pid })); await lock.sync();
    let receipt: Receipt;
    try { receipt = JSON.parse(await readFile(`${name}.json`, 'utf8')) as Receipt; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Invalid durable publication receipt'); receipt = { scope, effects: {} }; }
    requireThat(receipt.scope === scope && receipt.effects && typeof receipt.effects === 'object', 'Receipt scope mismatch');
    const save = async () => {
      assertOwned(); const tmp = `${name}.${randomUUID()}.tmp`;
      const f = await open(tmp, 'wx', 0o600);
      try { await f.writeFile(JSON.stringify(receipt)); await f.sync(); } finally { await f.close(); }
      assertOwned(); await rename(tmp, `${name}.json`);
      await syncDirectory(dir);
    };
    const ghEnv: NodeJS.ProcessEnv = { PATH: env.PATH, SystemRoot: env.SystemRoot, HOME: env.HOME, USERPROFILE: env.USERPROFILE, GH_TOKEN: env.GH_TOKEN, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' };
    const actor = publishingActor(env);
    const api = async (path: string, method = 'GET', fields: Record<string, string | number | boolean> = {}): Promise<any> => {
      requireThat(path === 'user' || path.startsWith('installation/repositories?') || path === 'installation/repositories' || path === `users/${encodeURIComponent(actor?.login ?? '')}` || path.startsWith(`repos/${repo.slug}/` ) || path === `repos/${repo.slug}`, 'GitHub endpoint outside repository');
      const args = ['api', '--hostname', 'github.com', '--method', method, path];
      for (const [k, v] of Object.entries(fields)) args.push(typeof v === 'string' ? '-f' : '-F', `${k}=${v}`);
      if (method !== 'GET') {
        if (beforeWrite) await beforeWrite();
        assertOwned();
      }
      const text = await command('gh', args, root, ghEnv);
      return text ? JSON.parse(text) : null;
    };
    const app = actor?.type === 'Bot';
    if (app) {
      let member = false;
      for (let page = 1; page <= 100; page++) {
        const listing = await api(`installation/repositories?per_page=100&page=${page}`);
        requireThat(Array.isArray(listing.repositories), 'Installation membership unavailable');
        member ||= listing.repositories.some((r: any) => r.full_name?.toLowerCase() === repo.slug.toLowerCase());
        if (listing.repositories.length < 100) break;
      }
      requireThat(member, 'Installation does not include repository');
    }
    // A personal token must prove whose it is; an App token cannot read /user.
    const principal = await api(app ? `users/${encodeURIComponent(actor.login)}` : 'user');
    requireThat(!actor || principal.login === actor.login, 'Publishing identity mismatch');
    requireThat(Number.isSafeInteger(principal.id) && typeof principal.login === 'string' && principal.type === (actor?.type ?? 'Bot'), 'Authenticated GitHub publishing principal unavailable');
    // NightCrew never reopens issues, so a reopen by a personal-token owner is always a human decision.
    const humanReopen = (e: { event?: string; actor?: { id?: number; type?: string } }) => e.event === 'reopened' && (principal.type !== 'Bot' || e.actor?.id !== principal.id || e.actor?.type !== 'Bot');
    const info = await api(`repos/${repo.slug}`);
    requireThat(info.full_name?.toLowerCase() === repo.slug.toLowerCase() && info.permissions?.push === true && !info.archived, 'Repository write capability unavailable');
    const prefix = `repos/${repo.slug}`;
    const pages = async (path: string) => {
      const all: any[] = [];
      for (let page = 1; page <= 100; page++) { const rows = await api(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`); requireThat(Array.isArray(rows), 'Invalid remote listing'); all.push(...rows); if (rows.length < 100) return all; }
      throw new Error('Remote reconciliation listing incomplete');
    };
    const marker = publicationMarker(scope);
    // A found remote effect is reconciled, never re-dispatched; the label names the effect kind only.
    const effect = async (label: StepName, key: string, reconcile: () => Promise<unknown | undefined>, mutate: () => Promise<unknown>) => {
      const found = await reconcile();
      if (found !== undefined) { receipt.effects[key] = { state: 'done', value: found }; await save(); step(label, 'confirmed', signal.issue); return found; }
      requireThat(!receipt.effects[key], 'Ambiguous prior effect; unsafe retry blocked');
      // Check before recording intent too: a known authorization veto should not
      // reserve a remote effect that hasn't yet been dispatched.
      if (beforeWrite) await beforeWrite();
      receipt.effects[key] = { state: 'pending' }; await save();
      assertOwned();
      step(label, 'started', signal.issue);
      let value: unknown;
      try { value = await mutate(); } catch (error) { step(label, 'failed', signal.issue); throw error; }
      receipt.effects[key] = { state: 'done', value }; await save(); step(label, 'completed', signal.issue); return value;
    };
    const botComment = async (issue: number, body: string, key: string) => {
      const tag = `${marker}\n<!-- effect:${digest(key)} -->`;
      return effect('publisher-comment', key, async () => {
        const matches = (await pages(`${prefix}/issues/${issue}/comments`)).filter(c => typeof c.body === 'string' && c.body.includes(tag));
        requireThat(matches.length <= 1 && matches.every(c => c.user?.id === principal.id && c.user?.login === principal.login), 'Comment receipt identity mismatch or ambiguity');
        return matches[0];
      }, () => api(`${prefix}/issues/${issue}/comments`, 'POST', { body: `${body}\n\n${tag}` }));
    };
    if (assessment.disposition === 'duplicate' || assessment.disposition === 'already-fixed') {
      requireThat(Number.isSafeInteger(signal.issue) && signal.issue! > 0 && assessment.evidence.length > 0, 'Confirmed issue evidence required');
      const issue = signal.issue!;
      const current = await api(`${prefix}/issues/${issue}`);
      requireThat(!current.pull_request, 'Issue disposition cannot mutate a pull request');
      if (assessment.disposition === 'already-fixed') {
        const ref = assessment.fixRef;
        requireThat(ref && (sha.test(ref) || /^#[1-9]\d*$/.test(ref)), 'Fix reference must be a full commit SHA or same-repository PR number');
        if (sha.test(ref)) { const commit = await api(`${prefix}/commits/${ref}`); requireThat(commit.sha === ref, 'Fix commit mismatch'); const cmp = await api(`${prefix}/compare/${ref}...${encodeURIComponent(info.default_branch)}`); requireThat(cmp.status === 'ahead' || cmp.status === 'identical', 'Fix is not on default branch'); }
        else { const pr = await api(`${prefix}/pulls/${ref.slice(1)}`); requireThat(pr.merged_at && pr.base?.repo?.full_name?.toLowerCase() === repo.slug.toLowerCase(), 'Fix PR is not merged in this repository'); }
        await botComment(issue, `Already fixed by ${ref}. Release/shipping status not verified.`, `fixed:${issue}:${ref}`);
        return { status: 'published', reason: 'Validated fix linked; no patch created' };
      }
      const canonical = assessment.canonicalIssue;
      requireThat(Number.isSafeInteger(canonical) && canonical! > 0 && canonical !== issue, 'Valid same-repository canonical issue required');
      await api(`${prefix}/issues/${canonical}`);
      await botComment(issue, `Duplicate of #${canonical}\n\n${safeText(assessment.reason).replace(/(^|\n)Duplicate of #/g, '$1Reason: Duplicate of #')}`, `duplicate:${issue}:${canonical}`);
      const labels = await pages(`${prefix}/labels`);
      if (labels.some(l => l.name === 'duplicate')) await effect('publisher-label', `label:${issue}`, async () => (await api(`${prefix}/issues/${issue}`)).labels.some((l: any) => l.name === 'duplicate') ? true : undefined, () => api(`${prefix}/issues/${issue}/labels`, 'POST', { 'labels[]': 'duplicate' }));
      if (repo.closeDuplicates) {
        const events = await pages(`${prefix}/issues/${issue}/events`);
        const reopenedByHuman = events.some(humanReopen);
        if (!reopenedByHuman) await effect('publisher-close', `close:${issue}`, async () => (await api(`${prefix}/issues/${issue}`)).state === 'closed' ? true : undefined, async () => {
          const latest = await pages(`${prefix}/issues/${issue}/events`);
          requireThat(!latest.some(humanReopen), 'Human reopen prevents closure');
          return api(`${prefix}/issues/${issue}`, 'PATCH', { state: 'closed', state_reason: 'not_planned' });
        });
      }
      return { status: 'published', reason: 'Duplicate reconciled; human reopen respected' };
    }
    requireThat(assessment.disposition === 'repair' && repair && verification?.passed === true, 'Passing independent verification required');
    requireThat(verification.evidence.length > 0 && assessment.evidence.length > 0 && repo.checks?.length, 'Missing suite or independent evidence');
    requireThat(sha.test(repair.sha) && sha.test(repair.base) && repair.sha !== repair.base, 'Exact distinct candidate and base SHAs required');
    requireThat(!signal.base || signal.base === repair.base, 'Signal base and verified repair base differ');
    requireThat(signal.kind !== 'pull-request' || repo.allowPrRepairs === true, 'Pull request repairs disabled');
    const worktree = await realpath(repair.worktree);
    requireThat(!inside(worktree, stateRoot), 'Receipt directory cannot be in candidate checkout');
    const gitEnv: NodeJS.ProcessEnv = { PATH: env.PATH, SystemRoot: env.SystemRoot, HOME: dir, ...(beforeWrite ? { GIT_NO_REPLACE_OBJECTS: '1' } : {}), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
    const git = (args: string[], env = gitEnv) => command('git', ['-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), '-c', 'core.fsmonitor=false', ...args], worktree, env);
    const branch = publicationBranch(scope, principal.id);
    const baseBranch = repo.defaultBranch ?? info.default_branch;
    requireThat(baseBranch === info.default_branch && baseBranch !== branch && typeof baseBranch === 'string' && /^[\w./-]+$/.test(baseBranch), 'Only configured default target base is supported');
    const remoteRef = async (ref: string): Promise<string | undefined> => {
      // List matching refs rather than converting an arbitrary API failure into absence.
      const rows = await api(`${prefix}/git/matching-refs/heads/${encodeURIComponent(ref)}`);
      requireThat(Array.isArray(rows), 'Cannot reconcile remote ref');
      const exact = rows.filter((r: any) => r.ref === `refs/heads/${ref}`);
      requireThat(exact.length <= 1 && exact.every((r: any) => r.object?.type === 'commit' && typeof r.object.sha === 'string' && sha.test(r.object.sha)), 'Ambiguous or invalid remote ref');
      return exact[0]?.object?.sha;
    };
    const allowed = repo.allowedPaths;
    requireThat(allowed?.length && assessment.allowedPaths.length, 'Explicit path scope required');
    const pathAllowed = (path: string, rules: string[]) => rules.some(rule => {
      if (!rule || rule.startsWith('/') || rule.includes('\\') || rule.split('/').includes('..') || /[*?]/.test(rule)) return false;
      return path === rule || (rule.endsWith('/') && path.startsWith(rule));
    });
    const checkCandidate = async () => {
      requireThat((await git(['rev-parse', '--show-toplevel'])) === worktree, 'Candidate must be worktree root');
      requireThat((await git(['rev-parse', 'HEAD'])) === repair.sha, 'Candidate HEAD changed');
      requireThat((await git(['status', '--porcelain=v1', '--untracked-files=all'])).length === 0, 'Candidate worktree is not clean');
      requireThat((await git(['merge-base', repair.base, repair.sha])) === repair.base, 'Candidate does not descend from pinned base');
      await git(['diff', '--check', `${repair.base}...${repair.sha}`]);
      const names = (await git(['-c', 'core.quotePath=false', 'diff', '--name-only', '--no-ext-diff', '--no-renames', '-z', `${repair.base}...${repair.sha}`])).split('\0').filter(Boolean);
      requireThat(names.every(p => !/^(?:\.github\/(?:workflows|actions)(?:\/|$)|\.gitmodules$|sonar-project\.properties$)/i.test(p)), 'Workflow runner or scanner security policy changes rejected');
      requireThat(names.length > 0 && names.every(p => pathAllowed(p, allowed!) && pathAllowed(p, assessment.allowedPaths)), 'Changed paths exceed approved scope');
      requireThat(await remoteRef(baseBranch) === repair.base, 'Remote target base moved; reverify candidate');
      return names;
    };
    await checkCandidate();
    step('publisher-candidate', 'confirmed', signal.issue);
    const branchKey = `branch:${branch}:${repair.sha}`;
    const existingHead = await remoteRef(branch);
    requireThat(!existingHead || (existingHead === repair.sha && receipt.effects[branchKey]), 'Existing branch is not this recorded bot candidate');
    // Pin the verification receipt to this candidate before staging. A changed candidate
    // requires a new verification, rather than reusing another candidate's success.
    const verificationKey = `verification:${repair.sha}:${repair.base}`;
    const verificationDigest = digest(JSON.stringify(verification));
    const priorVerification = receipt.effects[verificationKey];
    if (priorVerification) {
      requireThat(priorVerification.state === 'done' && priorVerification.value === verificationDigest, 'Independent verification receipt changed');
    } else {
      receipt.effects[verificationKey] = { state: 'done', value: verificationDigest }; await save();
    }
    requireThat(config.scan && config.sonarUrl && repo.sonarProject, 'Trusted scanner, project and Sonar endpoint required; no draft workaround');
    const sonar = new URL(config.sonarUrl);
    requireThat(sonar.protocol === 'https:' && !sonar.username && !sonar.password && !sonar.search && !sonar.hash, 'Sonar URL must be trusted HTTPS without credentials');
    const sonarToken = env.SONAR_TOKEN;
    requireThat(sonarToken && !/[\r\n]/.test(sonarToken), 'Sonar capability unavailable');
    const sonarEndpoint = (endpoint: string, params: Record<string, string>) => {
      const url = new URL(`${sonar.toString().replace(/\/$/, '')}/${endpoint}`);
      requireThat(url.origin === sonar.origin, 'Foreign Sonar request blocked');
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      return url;
    };
    const sonarGet = async (url: URL): Promise<any> => {
      const response = await capabilities.fetch(url, { headers: { Authorization: `Basic ${Buffer.from(`${sonarToken}:`).toString('base64')}` }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
      requireThat(response.ok, 'Sonar API capability unavailable');
      const text = await response.text(); requireThat(text.length < 2_000_000, 'Sonar response too large'); return JSON.parse(text);
    };
    const scanAnchor = sonarRepair && Object.freeze({ caseId, signalId: sonarRepair.signalId,
      findingKey: sonarRepair.findingKey, findingVersion: sonarRepair.findingVersion, repository: repo.slug,
      sonarUrl: sonar.toString(), project: repo.sonarProject, baseBranch, base: repair.base, branch, candidate: repair.sha });
    if (capabilities.approveScan) {
      requireThat(scanAnchor && capabilities.approveScan(scanAnchor), 'No matching patch approval for scanner submission');
    }
    const scanKey = `scan:${repair.sha}:${repair.base}:${branch}`;
    let scan = receipt.effects[scanKey];
    if (scan) step('publisher-scan', 'resumed', signal.issue);
    else {
      requireThat(isAbsolute(config.scan.file), 'Scanner executable must be an absolute trusted operator path');
      const scannerExecutable = executable!;
      requireThat(!inside(worktree, scannerExecutable) && !inside(root, scannerExecutable), 'Candidate-owned scanner executable rejected');
      requireThat(!/(?:^|[\\/])(?:node|nodejs|npm|npx|python[\d.]*|ruby|bash|sh|cmd|powershell|pwsh)(?:\.exe)?$/i.test(scannerExecutable), 'Scanner must be a trusted scanner executable, not a general interpreter');
      requireThat(!config.scan.args.some(a => /sonar\.(?:token|login|password|scanner\.metadataFilePath|projectBaseDir|host\.url|projectKey|branch\.name|scm\.revision|working\.directory)\s*=/i.test(a)), 'Scanner identity or credential overrides rejected');
      const taskFile = `${name}.${digest(scanKey)}.report-task.txt`;
      // Refuse old metadata rather than claiming a stale scan as this invocation.
      try { await lstat(taskFile); throw new Error('Preexisting scanner receipt; clean trusted scan workspace required'); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      if (beforeWrite) await beforeWrite();
      receipt.effects[scanKey] = { state: 'pending' }; await save();
      await checkCandidate();
      if (beforeWrite) await beforeWrite();
      assertOwned();
      step('publisher-scan', 'started', signal.issue);
      try { await command(scannerExecutable, [...config.scan.args, `-Dsonar.scanner.metadataFilePath=${taskFile}`, `-Dsonar.host.url=${sonar.toString().replace(/\/$/, '')}`, `-Dsonar.projectKey=${repo.sonarProject}`, `-Dsonar.branch.name=${branch}`, `-Dsonar.scm.revision=${repair.sha}`, '-Dsonar.working.directory=.scannerwork'], worktree, { ...gitEnv, SONAR_TOKEN: sonarToken }, config.scan.timeoutMs ?? 300_000); }
      catch (error) { step('publisher-scan', 'failed', signal.issue); throw error; }
      step('publisher-scan', 'completed', signal.issue);
      scan = receipt.effects[scanKey];
    }
    if (!scan.value) {
      // Even a failed scanner can have submitted a task. Recover the exact task from
      // its durable report, never resubmit an unknown upload.
      const taskFile = `${name}.${digest(scanKey)}.report-task.txt`;
      requireThat(!(await lstat(taskFile)).isSymbolicLink() && inside(await realpath(dir), await realpath(taskFile)), 'Unsafe scanner report path');
      const properties = Object.fromEntries((await readFile(taskFile, 'utf8')).split(/\r?\n/).filter(l => l.includes('=')).map(l => { const at = l.indexOf('='); return [l.slice(0, at), l.slice(at + 1)]; }));
      requireThat(properties.projectKey === repo.sonarProject && /^[\w-]+$/.test(properties.ceTaskId ?? ''), 'Scanner task/project identity missing');
      requireThat(properties.serverUrl?.replace(/\/$/, '') === sonar.toString().replace(/\/$/, ''), 'Scanner server mismatch');
      scan.value = { taskId: properties.ceTaskId }; await save();
    }
    const taskId = (scan.value as { taskId: string }).taskId;
    requireThat(/^[\w-]+$/.test(taskId), 'Invalid persisted scan task');
    const task = (await sonarGet(sonarEndpoint('api/ce/task', { id: taskId }))).task;
    requireThat(task?.id === taskId && task.componentKey === repo.sonarProject, 'Sonar task project mismatch');
    if (task.status === 'PENDING' || task.status === 'IN_PROGRESS') { step('publisher-scan', 'waiting', signal.issue); return { status: 'waiting', reason: 'Exact scanner task pending; no PR created' }; }
    requireThat(task.status === 'SUCCESS' && typeof task.analysisId === 'string' && /^[\w-]+$/.test(task.analysisId), 'Sonar task failed or analysis missing');
    const analysisId: string = task.analysisId;
    const analysisRows = await sonarGet(sonarEndpoint('api/project_analyses/search', { project: repo.sonarProject, branch, ps: '100' }));
    const analyses: unknown = analysisRows?.analyses;
    const matchesScan = (a: unknown) => a !== null && typeof a === 'object' &&
      'key' in a && a.key === analysisId && 'revision' in a && a.revision === repair.sha;
    requireThat(Array.isArray(analyses) && analyses.some(matchesScan), 'Sonar analysis revision mismatch or unavailable');
    if (sonarRepair) requireThat(matchesScan(analyses[0]), 'Sonar remediation analysis was superseded');
    const analysisUrl = sonarEndpoint('api/qualitygates/project_status', { analysisId });
    const gate = await sonarGet(analysisUrl);
    requireThat(gate.projectStatus?.status === 'OK' && Array.isArray(gate.projectStatus.conditions) && gate.projectStatus.conditions.length > 0 && gate.projectStatus.conditions.every((c: any) => c.status === 'OK' || c.status === 'NOT_COMPUTED'), 'Sonar quality gate missing or failed');
    step('publisher-quality-gate', 'confirmed', signal.issue);
    if (sonarRepair && scanAnchor) {
      const { read, findingKey, findingVersion } = sonarRepair;
      const anchor = Object.freeze({ ...scanAnchor, taskId, analysisId });
      const packet = await read(anchor);
      requireThat(packet, 'Trusted Sonar remediation evidence unavailable');
      const { scope, evidence } = packet;
      requireThat(scope?.repository === anchor.repository && scope.project === anchor.project && scope.findingKey === findingKey &&
        scope.baseline?.branch === baseBranch && scope.baseline.sha === anchor.base &&
        scope.candidate?.branch === branch && scope.candidate.sha === anchor.candidate, 'Sonar remediation scope does not match this repair and finding');
      requireThat(evidence?.task?.id === taskId && evidence.task.analysisId === analysisId, 'Sonar remediation task or analysis does not match the authenticated scan');
      const decision = decideSonarRemediation(scope, evidence);
      requireThat(decision.outcome === 'verified' && decision.reason === 'finding-disappeared', `Sonar remediation veto: ${decision.reason}`);
      // The validator matched this current row to the selected baseline row.
      requireThat(evidence.current.finding?.key === findingKey && evidence.current.finding.version === findingVersion, 'Sonar remediation finding version does not match the pinned signal');
      scan.value = { taskId, remediation: { analysisId, findingKey, findingVersion, refs: decision.refs } };
      step('publisher-remediation', 'confirmed', signal.issue);
    }
    scan.state = 'done'; await save();
    // Scanner metadata is normally ignored. Any tracked or untracked candidate changes
    // are still disqualifying; never clean or commit them on behalf of the scanner.
    const verifiedPaths = await checkCandidate();
    const token = ghEnv.GH_TOKEN!;
    requireThat(token.length > 0 && !/[\r\n]/.test(token), 'Scoped GitHub credential unavailable');
    await effect('publisher-branch', branchKey, async () => {
      const head = await remoteRef(branch);
      requireThat(!head || head === repair.sha, 'Bot branch changed');
      return head === repair.sha ? head : undefined;
    }, async () => {
      await checkCandidate();
      const env = { ...gitEnv, GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '', GIT_CONFIG_KEY_1: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`, GIT_CONFIG_KEY_2: 'http.followRedirects', GIT_CONFIG_VALUE_2: 'false' };
      if (beforeWrite) await beforeWrite();
      assertOwned();
      await git(['push', '--porcelain', `https://github.com/${repo.slug}.git`, `${repair.sha}:refs/heads/${branch}`], env);
      requireThat(await remoteRef(branch) === repair.sha, 'Staged branch mismatch');
      return repair.sha;
    });
    requireThat(await remoteRef(branch) === repair.sha, 'Remote candidate changed after scan');
    const prKey = `pr:${branch}:${baseBranch}`;
    const findPR = async () => {
      const prs = await pages(`${prefix}/pulls?state=all&head=${encodeURIComponent(`${repo.slug.split('/')[0]}:${branch}`)}`);
      const matches = prs.filter(p => p.head?.ref === branch && p.head?.repo?.full_name?.toLowerCase() === repo.slug.toLowerCase());
      requireThat(matches.length <= 1, 'Multiple PRs for deterministic bot branch');
      if (!matches.length) return undefined;
      const p = matches[0];
      requireThat(p.user?.id === principal.id && p.body?.includes(marker) && p.base?.ref === baseBranch && p.head?.sha === repair.sha && p.state === 'open' && !p.draft, 'Existing PR is not the authenticated case candidate');
      return p;
    };
    const pr = await effect('publisher-pull-request', prKey, findPR, async () => {
      const changedPaths = await checkCandidate(); requireThat(await remoteRef(branch) === repair.sha, 'Candidate branch changed before PR creation');
      requireThat(JSON.stringify(changedPaths) === JSON.stringify(verifiedPaths), 'Candidate paths changed after analysis');
      const text = (value: string, limit?: number) => publicationText(value, [token, sonarToken, env.SONAR_TOKEN], limit);
      const acceptance = assessment.acceptance!;
      const body = [
        `## Repro\n${text(signal.title, 200)}\nScenario: ${text(acceptance.scenario)}\nExpected: ${text(acceptance.expected)}\nObserved on pinned base ${repair.base}: ${text(acceptance.observed)}`,
        `## Cause\n${text(assessment.rootCause!)}`,
        `## Fix\nCandidate ${repair.sha} changes ${changedPaths.length} file(s):\n${changedPaths.map(p => `- \`${text(p, 200).replace(/`/g, "'")}\``).join('\n')}`,
        `## Verification\n${text(verification.reason)}\nIndependent verification covers exact candidate and base.\nSonar task ${taskId}, analysis ${text(analysisId, 100)}: quality gate OK.${repair.vortex ? `\nVortex evidence: ${repair.vortex.evidenceRef}` : ''}`,
        ...(sonarRepair ? [`Finding: ${text(sonarRepair.findingKey)} · [Exact analysis](${analysisUrl.href})`] : []),
        marker].join('\n\n');
      return api(`${prefix}/pulls`, 'POST', { title: `NightCrew: ${text(signal.title, 180)}`, head: branch, base: baseBranch, body, draft: false, maintainer_can_modify: false });
    }) as { html_url?: string };
    requireThat(typeof pr.html_url === 'string' && pr.html_url.startsWith(`https://github.com/${repo.slug}/pull/`), 'Invalid PR receipt URL');
    return { status: 'published', reason: 'Exact gated candidate published for human review; never merged', url: pr.html_url,
      ...(sonarRepair ? { analysisUrl: analysisUrl.toString() } : {}) };
  } catch (error) {
    // Only our fixed messages may escape; process/API bodies are never surfaced.
    const known = error instanceof PublicationFault;
    step('publisher-gates', 'blocked', signal.issue);
    return blocked(known ? safeText(error.message) : 'Publication capability or durable reconciliation unavailable; no unsafe retry');
  } finally {
    if (lock) {
      const path = `${mutexKey}.lock`;
      await lock.close().catch(() => {});
      // Ownership loss retains the lock for fenced supervisor recovery.
      try { assertOwned(); await unlink(path); } catch { /* fail closed */ }
    }
    if (mutexKey) activePublications.delete(mutexKey);
  }
}
