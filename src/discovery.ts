import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { redactUrlCredentials } from './pilot.ts';
import type { Config, RepoConfig, Signal, Kind, History, Command } from './types.ts';

const LIMIT = 1024 * 1024;
const CAP = 100;
type Obj = Record<string, any>;
const object = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): string => typeof v === 'string' ? v : '';
function clean(v: unknown, max = 3000): string {
  return redactUrlCredentials(text(v)).replace(/\b(?:gh[pousr]_[\w]+|github_pat_[\w]+)\b/g, '[redacted]')
    .replace(/\b(Bearer|Basic)\s+\S+/gi, '$1 [redacted]')
    .replace(/((?:token|password|secret|authorization|api[-_]?key)\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]')
    .replace(/[\u0000-\u0008\u000b-\u001f]/g, '').slice(0, max);
}
// Preserve the existing UTF-16 order: locale-dependent ordering would change persisted delivery IDs.
function compareKeys(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (object(v)) return `{${Object.keys(v).sort(compareKeys).map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}
const hash = (v: unknown) => createHash('sha256').update(canonical(v)).digest('hex').slice(0, 24);
function signal(repo: RepoConfig, kind: Kind, key: string, revision: unknown, title: string, detail: string, evidence: string[], extra: Partial<Signal> = {}): Signal {
  return { ...extra, id: `${repo.slug}:${kind}:${hash(key)}:${hash(revision)}`, kind, repo: repo.slug,
    title: clean(title, 240), detail: clean(detail), evidence: evidence.slice(0, 30).map(v => clean(v, 1200)) };
}
function validate(repo: RepoConfig): void {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo.slug) || !isAbsolute(repo.path)) throw new Error('Configure an owner/repository slug and absolute checkout path');
}
function env(auth = false): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of ['PATH', 'SystemRoot', 'WINDIR', 'PATHEXT', 'HOME', 'USERPROFILE', 'TMP', 'TEMP']) if (process.env[k]) out[k] = process.env[k];
  if (auth) for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR']) if (process.env[k]) out[k] = process.env[k];
  return { ...out, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_OPTIONAL_LOCKS: '0', NO_COLOR: '1' };
}
async function run(repo: RepoConfig, command: Command, auth = false): Promise<{ code: number; stdout: string }> {
  if (!command.file || command.file.includes('\0') || command.args.some(a => typeof a !== 'string' || a.includes('\0'))) throw new Error('Invalid trusted command configuration');
  return new Promise((yes, no) => {
    const child = spawn(command.file, command.args, { cwd: repo.path, shell: false, windowsHide: true, env: env(auth), stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; let size = 0; let failed = false;
    const stop = (message: string) => { if (!failed) { failed = true; child.kill('SIGKILL'); no(new Error(message)); } };
    const timer = setTimeout(() => stop('Read operation timed out; check source availability or trusted command timeout'), Math.max(100, Math.min(command.timeoutMs ?? 20000, 120000)));
    child.stdout.on('data', (b: Buffer) => { size += b.length; if (size > LIMIT) stop('Source output exceeds 1 MiB; narrow configured scope'); else output += b.toString('utf8'); });
    child.stderr.on('data', (b: Buffer) => { size += b.length; if (size > LIMIT) stop('Source output exceeds 1 MiB; narrow configured scope'); });
    child.on('error', () => { clearTimeout(timer); stop('Unable to launch trusted reader; check executable installation and configuration'); });
    child.on('close', (code, sig) => { clearTimeout(timer); if (!failed) { if (sig || code === null) no(new Error('Reader terminated without an exit result')); else yes({ code, stdout: output }); } });
  });
}
async function git(repo: RepoConfig, args: string[]): Promise<string> {
  const result = await run(repo, { file: 'git', args: ['--no-pager', '-c', 'core.fsmonitor=false', ...args] });
  if (result.code !== 0) throw new Error('Git read failed; verify local checkout, default branch and available history');
  return result.stdout.trim();
}
async function gh(repo: RepoConfig, endpoint: string): Promise<any> {
  const result = await run(repo, { file: 'gh', args: ['api', '--hostname', 'github.com', '--method', 'GET', endpoint] }, true);
  if (result.code !== 0) throw new Error('GitHub read failed; verify pre-provisioned read access, rate limit and repository permissions');
  try { return JSON.parse(result.stdout); } catch { throw new Error('GitHub returned invalid JSON'); }
}
async function pages(repo: RepoConfig, suffix: string): Promise<any[]> {
  const rows: any[] = [];
  for (let p = 1; p <= 3; p++) {
    const value = await gh(repo, `repos/${repo.slug}/${suffix}${suffix.includes('?') ? '&' : '?'}per_page=100&page=${p}`);
    if (!Array.isArray(value)) throw new Error('Unexpected GitHub list response');
    rows.push(...value); if (value.length < 100) return rows;
  }
  throw new Error('GitHub source exceeds 300 records; narrow scope before discovery');
}
const bot = (row: Obj) => row.user?.type === 'Bot' || /\[bot\]$/i.test(text(row.user?.login)) || /<!--\s*nightcrew[: -]/i.test(text(row.body));
function url(value: unknown): string | undefined {
  try { const u = new URL(text(value)); return u.protocol === 'https:' && !u.username && !u.password ? u.toString() : undefined; } catch { return undefined; }
}
async function issues(repo: RepoConfig, selected?: number): Promise<Signal[]> {
  const rows = selected === undefined
    ? await pages(repo, 'issues?state=open&sort=updated&direction=desc')
    : [object(await gh(repo, `repos/${repo.slug}/issues/${selected}`))];
  return rows.filter(r => (selected === undefined || (r.number === selected && r.state === 'open')) && !r.pull_request && !bot(r))
    .map(r => issueSignal(repo, r));
}
export function issueSignal(repo: RepoConfig, r: Obj): Signal {
  return signal(repo, 'issue', String(r.number), [r.updated_at, r.title, r.body], r.title, text(r.body),
    [`GitHub issue #${r.number}; updated ${r.updated_at}`, clean(r.body)], { issue: r.number, url: url(r.html_url) });
}
async function sonar(config: Config, repo: RepoConfig): Promise<Signal[]> {
  if (!repo.sonarProject || !config.sonarUrl) throw new Error('Sonar requires sonarProject and trusted sonarUrl');
  const base = new URL(config.sonarUrl);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) throw new Error('Sonar URL must be a credential-free HTTPS service URL');
  const token = process.env.SONAR_TOKEN;
  if (!token) throw new Error('Sonar authentication unavailable; restore pre-provisioned trusted-process SONAR_TOKEN');
  const output: Signal[] = [];
  for (let p = 1; p <= 3; p++) {
    const endpoint = new URL(`${base.pathname.replace(/\/$/, '')}/api/issues/search`, base.origin);
    endpoint.search = new URLSearchParams({ componentKeys: repo.sonarProject, resolved: 'false', ps: '100', p: String(p) }).toString();
    let body: any;
    try {
      const response = await fetch(endpoint, { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new Error();
      body = JSON.parse(await boundedResponse(response));
    } catch { throw new Error('Sonar read failed; check trusted service URL, pre-provisioned access and service health'); }
    if (!Array.isArray(body.issues)) throw new Error('Unexpected Sonar issues response');
    for (const r of body.issues) {
      if (r.project !== repo.sonarProject) continue;
      output.push(signal(repo, 'sonar', text(r.key), r, text(r.message), `${r.rule}: ${r.message}`, [`Component ${clean(r.component)} line ${Number(r.line) || 'unknown'}`, `Rule ${clean(r.rule)}; severity ${clean(r.severity)}; status ${clean(r.status)}`], { data: { key: clean(r.key), component: clean(r.component), line: r.line, rule: clean(r.rule) } }));
    }
    const total = Number(body.paging?.total ?? body.total);
    if (body.issues.length < 100 || (Number.isFinite(total) && total <= p * 100)) return output;
  }
  throw new Error('Sonar exceeds 300 findings; narrow project scope');
}
async function boundedResponse(response: Response): Promise<string> {
  if (!response.body) throw new Error('Empty response');
  const reader = response.body.getReader(); const chunks: Buffer[] = []; let size = 0;
  try { while (true) { const { value, done } = await reader.read(); if (done) break; size += value.length; if (size > LIMIT) throw new Error('Response too large'); chunks.push(Buffer.from(value)); } } finally { await reader.cancel(); }
  return Buffer.concat(chunks).toString('utf8');
}
async function dependencies(repo: RepoConfig): Promise<Signal[]> {
  const rows = await pages(repo, 'dependabot/alerts?state=open');
  return rows.map(r => {
    const a = r.security_advisory ?? {}; const v = r.security_vulnerability ?? {};
    const evidence = [`Package ${clean(r.dependency?.package?.ecosystem)}:${clean(r.dependency?.package?.name)}; manifest ${clean(r.dependency?.manifest_path)}`, `Advisory ${clean(a.ghsa_id)}; severity ${clean(a.severity)}; affected ${clean(v.vulnerable_version_range)}; first fixed ${clean(v.first_patched_version?.identifier) || 'unavailable'}`];
    return signal(repo, 'dependency', String(r.number), [r.updated_at, evidence], `Dependency risk: ${clean(r.dependency?.package?.name)}`, 'Read-only Dependabot risk observation; assess applicability and upgrade compatibility. No exploit content collected.', evidence, { url: url(r.html_url), data: { alert: r.number } });
  });
}
async function flaky(repo: RepoConfig): Promise<Signal[]> {
  if (!repo.flake) throw new Error('Flaky discovery requires a trusted flake command');
  const initialBase = await git(repo, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const initialTree = await git(repo, ['status', '--porcelain=v1', '--untracked-files=normal']);
  const results: number[] = [];
  for (let n = 0; n < 4; n++) { const r = await run(repo, repo.flake); if (r.code !== 0 && r.code !== 1) throw new Error('Flake command must return 0 for pass or 1 for assertion failure; infrastructure failures are not flakes'); results.push(r.code); }
  if (!results.includes(0) || !results.includes(1)) return [];
  const base = await git(repo, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const finalTree = await git(repo, ['status', '--porcelain=v1', '--untracked-files=normal']);
  if (base !== initialBase || initialTree || finalTree) throw new Error('Flake assessment requires an unchanged clean checkout across repeated runs');
  return [signal(repo, 'flaky', hash(repo.flake), [base, 'mixed-pass-fail'], 'Intermittent configured check', 'The same trusted command passed and failed across four runs; independent reproduction is required.', results.map((r, i) => `Run ${i + 1}: ${r === 0 ? 'pass' : 'assertion failure'}`), { base, data: { outcomes: results } })];
}
async function readFeed(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error('Operator feed path must be absolute');
  const file = await open(path, 'r');
  try {
    const stat = await file.stat(); if (!stat.isFile() || stat.size > LIMIT) throw new Error('Feed must be a regular file no larger than 1 MiB');
    const data = Buffer.alloc(LIMIT + 1); let offset = 0;
    while (offset < data.length) { const r = await file.read(data, offset, data.length - offset, null); if (!r.bytesRead) break; offset += r.bytesRead; }
    if (offset > LIMIT) throw new Error('Feed exceeds 1 MiB');
    return data.subarray(0, offset).toString('utf8');
  } finally { await file.close(); }
}
async function events(repo: RepoConfig, kind: 'incident' | 'alert'): Promise<Signal[]> {
  const path = repo.feeds?.[kind]; if (!path) throw new Error(`Configure feeds.${kind} as an operator-owned JSONL file`);
  const lines = (await readFeed(path)).split(/\r?\n/).filter(l => l.trim());
  if (lines.length > 1000) throw new Error('Feed exceeds 1000 records; rotate operator feed');
  const groups = new Map<string, Obj[]>();
  const deliveries = new Set<string>();
  for (const line of lines) {
    const r: unknown = JSON.parse(line);
    if (!object(r) || r.repo !== repo.slug || !/^[\w./:-]{1,120}$/.test(text(r.service)) || !/^[\w./:-]{1,120}$/.test(text(r.key)) || !text(r.timestamp) || !Number.isFinite(Date.parse(r.timestamp))) throw new Error('Feed requires repo, normalized service/key, ISO timestamp, title and optional detail/evidence');
    if (!text(r.title)) throw new Error('Feed record requires title');
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(r.timestamp)) throw new Error('Feed timestamp must include ISO date, time and timezone');
    const delivery = hash(r); if (deliveries.has(delivery)) continue; deliveries.add(delivery);
    const time = Date.parse(r.timestamp); const bucket = Math.floor(time / 3600000);
    const key = kind === 'alert' ? `${r.service}:${r.key}:${bucket}` : `${r.service}:${r.key}`;
    const group = groups.get(key) ?? []; group.push(r); groups.set(key, group);
  }
  if (groups.size > CAP) throw new Error('Feed exceeds 100 groups; rotate or narrow feed');
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([key, records]) => {
    records.sort((a, b) => text(a.timestamp).localeCompare(text(b.timestamp)) || canonical(a).localeCompare(canonical(b)));
    const latest = records[records.length - 1];
    const evidence = records.slice(-20).map(r => `${new Date(Date.parse(r.timestamp)).toISOString()} ${clean(r.service)} ${clean(r.key)}: ${clean(r.detail || r.title, 600)}${Array.isArray(r.evidence) ? `; ${r.evidence.slice(0, 3).map((e: unknown) => clean(e, 150)).join('; ')}` : ''}`);
    return signal(repo, kind, key, records, latest.title, `${records.length} operator observations. ${clean(latest.detail)}`, evidence, { data: { service: latest.service, key: latest.key, first: records[0].timestamp, last: latest.timestamp, count: records.length } });
  });
}

export async function configuration(repo: RepoConfig, includeLocalScalars = false): Promise<Signal[]> {
  if (!repo.feeds?.config) throw new Error('Configure feeds.config as an operator-owned JSON snapshot');
  const snapshot: unknown = JSON.parse(await readFeed(repo.feeds.config));
  if (!object(snapshot) || !object(snapshot.desired) || !object(snapshot.actual)) throw new Error('Config snapshot requires desired and actual JSON objects');
  const changes: { path: string; operation: string; fingerprint: string; values?: { desired: number | boolean; actual: number | boolean } }[] = [];
  const safeScalar = (value: unknown): value is number | boolean => typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
  const walk = (desired: any, actual: any, path: string, depth: number, hasDesired = true, hasActual = true): void => {
    if (depth > 24 || changes.length >= 200) throw new Error('Config snapshot exceeds depth 24 or 200 changed paths; narrow snapshot');
    if (hasDesired === hasActual && canonical(desired) === canonical(actual)) return;
    if (hasDesired && hasActual && object(desired) && object(actual)) {
      for (const key of [...new Set([...Object.keys(desired), ...Object.keys(actual)])].sort(compareKeys)) {
        if (/\r|\n|\0/.test(key) || key.length > 120) throw new Error('Snapshot contains unsupported config path keys');
        // Secret-bearing subtrees are represented only by their safe parent path.
        if (/secret|password|token|credential|private.?key/i.test(key)) {
          if (canonical(desired[key]) !== canonical(actual[key])) changes.push({ path: `${path}/[sensitive-field]`, operation: 'review sensitive configuration difference', fingerprint: 'sensitive-difference' });
        } else walk(desired[key], actual[key], `${path}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, depth + 1, Object.hasOwn(desired, key), Object.hasOwn(actual, key));
      }
    } else {
      const values = includeLocalScalars && safeScalar(desired) && safeScalar(actual) ? { desired, actual } : undefined;
      changes.push({ path: path || '/', operation: !hasActual ? 'missing actual setting' : !hasDesired ? 'unexpected actual setting' : 'value differs', fingerprint: hash([hasDesired, hasActual, desired, actual]), ...(values && { values }) });
    }
  };
  walk(snapshot.desired, snapshot.actual, '', 0);
  return changes.map(({ values, ...change }) => signal(repo, 'config', change.path, change, `Configuration drift at ${change.path}`,
    values ? 'Operator snapshot comparison only; locally opted-in numeric or boolean values.' : 'Operator snapshot comparison only; no infrastructure changes performed and no raw values retained.',
    [`JSON Pointer ${change.path}: ${change.operation}`], { data: { path: change.path, operation: change.operation, ...values } }));
}

async function pulls(repo: RepoConfig): Promise<Signal[]> {
  if (!repo.allowPrRepairs) throw new Error('PR repair discovery requires allowPrRepairs=true');
  const rows = await pages(repo, 'pulls?state=open&sort=updated&direction=desc');
  const output: Signal[] = [];
  for (const r of rows.slice(0, 30)) {
    if (r.head?.repo?.full_name?.toLowerCase() !== repo.slug.toLowerCase() || r.base?.repo?.full_name?.toLowerCase() !== repo.slug.toLowerCase() || r.draft || bot(r)) continue;
    const sha = text(r.head?.sha); if (!/^[a-f0-9]{40,64}$/.test(sha)) continue;
    const checks = await gh(repo, `repos/${repo.slug}/commits/${sha}/check-runs?per_page=100&filter=latest`);
    const statuses = await gh(repo, `repos/${repo.slug}/commits/${sha}/status?per_page=100`);
    if (!Array.isArray(checks.check_runs) || Number(checks.total_count) > 100 || !Array.isArray(statuses.statuses) || Number(statuses.total_count) > 100) throw new Error('PR checks exceed bounded result set or response is invalid');
    const failures = checks.check_runs.filter((c: Obj) => c.status === 'completed' && ['failure', 'timed_out', 'action_required', 'startup_failure'].includes(c.conclusion))
      .map((c: Obj) => `${clean(c.name)}: ${clean(c.conclusion)}`);
    const latest = new Map<string, Obj>();
    for (const s of statuses.statuses) if (!latest.has(s.context)) latest.set(s.context, s);
    for (const s of latest.values()) if (['failure', 'error'].includes(s.state)) failures.push(`${clean(s.context)}: ${clean(s.state)}`);
    if (!failures.length) continue;
    const current = await gh(repo, `repos/${repo.slug}/pulls/${r.number}`);
    if (current.state !== 'open' || current.head?.sha !== sha || current.head?.repo?.full_name?.toLowerCase() !== repo.slug.toLowerCase()) continue;
    output.push(signal(repo, 'pull-request', String(r.number), [sha, failures.sort()], r.title, 'Failed checks observed on an opt-in, same-repository PR. Source head is evidence only; never push to that head.', [`Source head ${sha}; ref ${clean(r.head.ref)}`, ...failures], { pull: r.number, base: text(r.base.sha), url: url(r.html_url), data: { sourceHead: sha, sourceRef: clean(r.head.ref), body: clean(r.body) } }));
  }
  if (rows.length > 30) throw new Error('More than 30 open PRs; narrow PR discovery scope');
  return output;
}

function allowed(repo: RepoConfig, path: string): boolean {
  return !repo.allowedPaths?.length || repo.allowedPaths.some(p => path === p.replace(/\/$/, '') || path.startsWith(`${p.replace(/\/$/, '')}/`));
}
async function docs(repo: RepoConfig): Promise<Signal[]> {
  const branch = repo.defaultBranch ?? text((await gh(repo, `repos/${repo.slug}`)).default_branch);
  if (!branch || branch.startsWith('-') || !/^[\w./-]+$/.test(branch) || branch.includes('..')) throw new Error('Invalid configured default branch');
  // Resolve the authoritative GitHub default-branch head, never a stale local tracking ref.
  const remote = await gh(repo, `repos/${repo.slug}/commits/${encodeURIComponent(branch)}`);
  const head = text(remote.sha); if (!/^[a-f0-9]{40,64}$/.test(head)) throw new Error('Default branch head is unavailable');
  await git(repo, ['cat-file', '-e', `${head}^{commit}`]);
  const log = await git(repo, ['log', '--first-parent', '--merges', '-n', '5', '--format=%H%x09%P%x09%s', head, '--']);
  const output: Signal[] = [];
  for (const line of log.split('\n').filter(Boolean)) {
    const [sha, parents, subject] = line.split('\t'); const parent = parents?.split(' ')[0];
    if (!/^[a-f0-9]{40,64}$/.test(sha) || !parent) continue;
    const changed = (await git(repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', '--no-renames', parent, sha, '--'])).split('\n').filter(Boolean);
    if (changed.length > 100) throw new Error('Merge changes exceed 100 paths; narrow docs assessment scope');
    const code = changed.filter(p => allowed(repo, p) && /\.(?:[cm]?[jt]sx?|py|rs|go|java|cs|rb|php)$/.test(p));
    const references: string[] = [];
    for (const file of code.slice(0, 12)) {
      // Fixed-string path search against Markdown at the verified merge tree. No text is executed.
      const result = await run(repo, { file: 'git', args: ['--no-pager', '-c', 'core.fsmonitor=false', 'grep', '-n', '-I', '-F', '-e', file, sha, '--', '*.md', '*.mdx', '*.rst'] });
      if (result.code > 1) throw new Error('Unable to inspect documentation references in verified merge tree');
      if (result.code === 0) references.push(...result.stdout.split('\n').filter(Boolean).slice(0, 6).map(l => clean(l, 600)));
    }
    if (!references.length) continue;
    output.push(signal(repo, 'docs', sha, [sha, code, references], `Assess documentation after merge: ${subject ?? sha}`, 'Candidate observation, not a drift verdict: a default-branch merge changed code paths referenced by documentation. Verify whether the documented behavior actually changed before repairing.', [`Verified default branch head ${head}; merge ${sha}; first parent ${parent}`, ...code.slice(0, 12).map(p => `Changed code path ${p}`), ...references.slice(0, 15)], { base: sha, data: { merge: sha, changedPaths: code.slice(0, 12), observationOnly: true } }));
  }
  return output;
}

/** Sources are isolated. Errors deliberately omit provider stderr, URLs and exception text. */
export async function discover(config: Config, repo: RepoConfig): Promise<{ signals: Signal[]; errors: { kind: Kind; message: string }[] }> {
  const signals: Signal[] = []; const errors: { kind: Kind; message: string }[] = [];
  try { validate(repo); } catch { return { signals, errors: [{ kind: 'config', message: 'Invalid repository slug or absolute checkout path' }] }; }
  if (config.pilot) {
    if (repo.slug.toLowerCase() !== config.pilot.repo.toLowerCase()) return { signals, errors };
    try { return { signals: await issues(repo, config.pilot.issue), errors }; }
    catch { return { signals, errors: [{ kind: 'issue', message: 'Pilot issue read failed; check GitHub read access and the selected repository and issue' }] }; }
  }
  const defaults: Kind[] = ['issue'];
  if (repo.sonarProject) defaults.push('sonar');
  if (repo.flake) defaults.push('flaky');
  if (repo.allowPrRepairs) defaults.push('pull-request');
  for (const k of ['incident', 'alert', 'config'] as const) if (repo.feeds?.[k]) defaults.push(k);
  const adapters: Record<Kind, () => Promise<Signal[]>> = {
    issue: () => issues(repo), sonar: () => sonar(config, repo), dependency: () => dependencies(repo), flaky: () => flaky(repo),
    incident: () => events(repo, 'incident'), docs: () => docs(repo), 'pull-request': () => pulls(repo), alert: () => events(repo, 'alert'), config: () => configuration(repo),
  };
  for (const kind of [...new Set(repo.enabled ?? defaults)]) {
    try { signals.push(...await adapters[kind]()); }
    catch { errors.push({ kind, message: `${kind} discovery failed: verify trusted configuration, bounded input format, installed reader, pre-provisioned read permissions and source availability; no repair admitted for this source` }); }
  }
  return { signals: [...new Map(signals.map(s => [s.id, s])).values()], errors };
}

/** Candidate evidence only: callers must independently assess duplicate/already-fixed verdicts. Fail closed on incomplete reads. */
export async function history(_config: Config, repo: RepoConfig, input: Signal): Promise<History> {
  validate(repo);
  if (input.repo !== repo.slug) throw new Error('History signal repository does not match authorized repository');
  const terms = [...new Set(input.title.match(/[A-Za-z][A-Za-z0-9_]{3,35}/g) ?? [])].filter(t => !['the', 'with', 'from', 'this', 'that', 'issue', 'error'].includes(t.toLowerCase())).slice(0, 4);
  const related: History['related'] = []; const seen = new Set<number>();
  const queries = terms.length ? [terms.slice(0, 2).join(' '), ...terms.slice(0, 2)] : [];
  const candidates: number[] = [];
  if (input.issue) candidates.push(input.issue);
  if (input.pull) candidates.push(input.pull);
  for (const term of queries) {
    const q = `repo:${repo.slug} ${term}`;
    const result = await gh(repo, `search/issues?q=${encodeURIComponent(q)}&per_page=15&sort=updated&order=desc`);
    if (result.incomplete_results || !Array.isArray(result.items)) throw new Error('History search incomplete; retry before repair');
    for (const item of result.items) {
      // Search scope is additionally verified before any candidate is read.
      if (text(item.repository_url).toLowerCase() === `https://api.github.com/repos/${repo.slug}`.toLowerCase() && Number.isSafeInteger(item.number)) candidates.push(item.number);
    }
  }
  // Explicitly include previous merged PR fixes, even if issue search did not rank them.
  const merged = await gh(repo, `search/issues?q=${encodeURIComponent(`repo:${repo.slug} is:pr is:merged ${terms.slice(0, 2).join(' ')}`)}&per_page=15&sort=updated&order=desc`);
  if (merged.incomplete_results || !Array.isArray(merged.items)) throw new Error('Merged-fix search incomplete; retry before repair');
  for (const r of merged.items) if (text(r.repository_url).toLowerCase() === `https://api.github.com/repos/${repo.slug}`.toLowerCase()) candidates.push(r.number);
  const priorFixes: History['priorFixes'] = [];
  for (const number of candidates) {
    if (!Number.isSafeInteger(number) || number <= 0 || seen.has(number)) continue;
    if (seen.size >= 40) throw new Error('History candidate bound exceeded; refine assessment scope before repair');
    seen.add(number);
    const r = await gh(repo, `repos/${repo.slug}/issues/${number}`);
    if (typeof r.body !== 'string' && r.body !== null) throw new Error('History candidate body missing');
    related.push({ number, type: r.pull_request ? 'pull' : 'issue', state: clean(r.state, 30), title: clean(r.title, 500), body: clean(r.body ?? '', 65536), url: url(r.html_url) });
    if (r.pull_request) {
      const pr = await gh(repo, `repos/${repo.slug}/pulls/${number}`);
      if (pr.merged_at && /^[a-f0-9]{40,64}$/.test(text(pr.merge_commit_sha))) priorFixes.push({ sha: pr.merge_commit_sha, subject: clean(pr.title, 500) });
    }
  }
  const args = ['log', '-n', '30', '--format=%H%x09%s', '--regexp-ignore-case', '--fixed-strings'];
  for (const term of terms.slice(0, 3)) args.push(`--grep=${term}`);
  // Pin the configured base if available; do not treat report-provided revisions as options.
  const base = input.base && /^[a-f0-9]{40,64}$/.test(input.base) ? input.base : 'HEAD';
  args.push(base, '--');
  const paths = Array.isArray(input.data?.changedPaths) ? input.data.changedPaths : [];
  for (const p of paths.slice(0, 10)) if (typeof p === 'string' && !p.includes('\0') && !p.startsWith('/') && !p.split('/').includes('..') && allowed(repo, p)) args.push(`:(literal)${p}`);
  const parse = (log: string) => log.split('\n').filter(Boolean).map(line => { const [sha, ...subject] = line.split('\t'); return { sha, subject: clean(subject.join('\t'), 500) }; }).filter(r => /^[a-f0-9]{40,64}$/.test(r.sha));
  const targeted = parse(await git(repo, args));
  const merges = parse(await git(repo, ['log', '--first-parent', '--merges', '-n', '20', '--format=%H%x09%s', base, '--']));
  for (const r of targeted) if (/\b(fix|resolve|repair|revert)\b/i.test(r.subject)) priorFixes.push(r);
  return { related, merges, priorFixes: [...new Map(priorFixes.map(r => [r.sha, r])).values()].slice(0, 40) };
}
