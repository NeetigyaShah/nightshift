import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../../src/cli.ts';
import type { TriageJournal } from '../../src/issue-triage-journal.ts';
import type { TriageConfig } from '../../src/issue-triage-config.ts';
import type { TriagePorts } from '../../src/issue-triage-runtime.ts';

const fixturePem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const workerToken = 'fixture-worker-auth-only';
const slug = 'fixture/triage', prefix = `/repos/${slug}`;
const appBot = { id: 77, login: 'fixture-app[bot]', type: 'Bot' };
const owner = { id: 77, login: 'Fork-Owner', type: 'User' };
const personalToken = `github_pat_${'x'.repeat(40)}`;
const human = { id: 99, login: 'reporter', type: 'User' };
const bug = 'The empty query branch rejects a valid default request.';
const docs = 'The quickstart points readers at the obsolete settings filename.';
const answer = 'The service reads settings.json in its working directory.';
const feature = 'The exporter does not include a bulk report control.';
const text = Buffer.from([bug, docs, answer, feature].join('\n'));
const blob = 'e2306b134e1089fec0beccf91d0cc99b24ba3ff6'; // git hash-object of the pinned fixture
const commit = 'a'.repeat(40), tree = 'b'.repeat(40);
const policyNames = ['type: bug', 'type: docs', 'triage: hold'];
const repository = { id: 42, full_name: slug, archived: false, disabled: false, has_issues: true };
const proof = { protocol: 'nightcrew-issue-ask-v1', freshContext: true, noCheckout: true, noTools: true, noHostSecrets: true,
  providerOnlyEgress: true, privateEphemeralState: true, enforcedLimits: true };
const claim = (value: string, quote: string, excerptId = 'E1') => ({ value, citations: [{ excerptId, quote }] });
type Issue = ReturnType<typeof makeIssue>;
function makeIssue(number: number, title: string, updated: string, isBot = false, bot = appBot) {
  return { id: number + 100, number, html_url: `https://github.com/${slug}/issues/${number}`, title,
    body: 'PRIVATE_FIXTURE_BODY', state: 'open', locked: false, user: isBot ? bot : human, updated_at: updated,
    labels: [{ name: 'human: keep' }] };
}

export async function protocolFixture(options: { dry?: boolean; labels?: boolean; reply?: boolean; personal?: boolean } = {}) {
  const bot = options.personal ? owner : appBot;
  const root = await mkdtemp(join(tmpdir(), 'nightcrew-issue-v1-fixture-'));
  const path = join(root, 'checkout'), stateDir = join(root, 'state'), file = join(root, 'config.json');
  await mkdir(path);
  const epoch = Date.now();
  let now = epoch;
  const updated = () => new Date(now).toISOString();
  const settings: TriageConfig = { repositoryId: '42', app: options.personal ? { auth: 'token', botId: '77', botLogin: bot.login } :
      { id: '11', installationId: '22', botId: '77', botLogin: bot.login },
    startAt: new Date(epoch - 600_000).toISOString(), commit, evidence: [{ path: 'evidence.txt', startLine: 1, endLine: 4 }],
    policy: { version: 'fixture-v1', labels: { type: ['type: bug', 'type: docs'], area: [], priority: [], platform: [] }, holdLabels: ['triage: hold'], allowReply: true },
    worker: { origin: 'https://worker.example', route: 'fixture-route' }, effects: { labels: options.labels ?? !options.dry, reply: options.reply ?? !options.dry } };
  const config = { stateDir, repos: [{ path, slug, enabled: ['issue'] }], concurrency: 2, publish: false,
    triage: options.dry ? { ...settings, effects: undefined } : settings };
  const rows = new Map<number, Issue>(), comments = new Map<number, { id: number; user: typeof bot; body: string }[]>();
  const effects: { number: number; name: string }[] = [], mint: string[] = [], polls: string[] = [];
  const asks: { role: string; title: string }[] = [];
  const leases = new Map<string, { role: string; nonce: string }>();
  const toggles: { duplicate?: boolean; capped?: boolean; rateOnce?: boolean; noProof?: boolean; otherOwner?: boolean; hideComments?: boolean;
    rejectPost?: number; loseResponse?: boolean; corruptBlob?: boolean; ambiguousPost?: boolean;
    beforeIssueRead?: (row: Issue) => void | Promise<void> } = {};
  const issue = (number: number, title: string, isBot = false) => {
    const row = makeIssue(number, title, updated(), isBot, bot);
    rows.set(number, row);
    return row;
  };
  const fetch: typeof globalThis.fetch = async (input, req) => {
    const url = new URL(String(input)), route = url.pathname;
    const headers = new Headers(req?.headers), auth = headers.get('authorization');
    const data = req?.body ? JSON.parse(String(req.body)) : undefined;
    const reply = (x: unknown) => Response.json(x);
    assert.equal(req?.redirect, 'error');
    if (url.origin === settings.worker.origin) {
      assert.equal(auth, `Bearer ${workerToken}`);
      if (route === '/v1/preflight') return reply({ providerReady: true, nonce: data.nonce,
        proof: { ...proof, providerRoute: settings.worker.route, ...(toggles.noProof ? { noTools: false } : {}) } });
      if (route === '/v1/leases') {
        const leaseId = `fixture-lease-${String(leases.size + 1).padStart(5, '0')}`;
        leases.set(leaseId, { role: data.role, nonce: data.nonce });
        assert.equal(data.limits.stdoutBytes, 128 * 1024);
        return reply({ nonce: data.nonce, leaseId, expiresAt: new Date(Date.now() + 90_000).toISOString(),
          proof: { ...proof, role: data.role, providerRoute: settings.worker.route } });
      }
      const match = /^\/v1\/leases\/([^/]+)\/(run|release)$/.exec(route);
      assert.ok(match);
      const lease = leases.get(match[1]!);
      assert.ok(lease);
      assert.equal(data.nonce, lease.nonce);
      if (match[2] === 'release') return reply({ released: true, treeStopped: true });
      const args = data.args as string[], prompt = JSON.parse(data.stdin);
      assert.equal(args[args.indexOf('--deny-tool') + 1], '*');
      assert.doesNotMatch(data.stdin, new RegExp(workerToken));
      assert.equal(prompt.data.excerpts[0].text, text.toString());
      const title = prompt.data.issue.title as string;
      asks.push({ role: lease.role, title });
      if (title === 'rate' && lease.role === 'investigator' && toggles.rateOnce) {
        toggles.rateOnce = false;
        return new Response('PRIVATE_UPSTREAM_ERROR', { status: 429, headers: { 'retry-after': '1' } });
      }
      const response = title === 'question' ? { classification: claim('question', answer), labels: [], answers: [claim(answer, answer)] }
        : title === 'feature' ? { classification: claim('feature', feature), labels: [claim('type: future', feature)], answers: [] }
        : title === 'hostile' ? { classification: claim('bug', prompt.data.issue.body, 'issue'), labels: [claim('type: bug', prompt.data.issue.body, 'issue')], answers: [] }
        : title === 'docs' ? { classification: claim('docs', docs), labels: [claim('type: docs', docs)], answers: [] }
        : { classification: claim('bug', bug), labels: [claim('type: bug', bug)], answers: [] };
      return reply({ nonce: data.nonce, providerRoute: settings.worker.route, treeStopped: true, code: 0,
        stdout: JSON.stringify({ session_id: `sess_${match[1]}`, outcome: { status: 'completed' }, exit_classification: 'success',
          structured_output: response, metadata: 'PRIVATE_WORKER_STDOUT' }) });
    }
    assert.equal(url.origin, 'https://api.github.com');
    if (options.personal) {
      assert.equal(auth, `Bearer ${personalToken}`);
      if (route === '/user') return reply(toggles.otherOwner ? { ...owner, id: 78 } : owner);
    }
    if (route === '/app' || route.startsWith('/app/installations/')) {
      assert.match(auth ?? '', /^Bearer ey/);
      if (route === '/app') return reply({ id: 11, slug: 'fixture-app' });
      if (route === '/app/installations/22') return reply({ id: 22, app_id: 11, suspended_at: null, permissions: { issues: 'write', contents: 'read', metadata: 'read' } });
      assert.equal(route, '/app/installations/22/access_tokens');
      assert.equal(req?.method, 'POST');
      assert.equal(data.repository_ids.length, 1);
      mint.push(data.permissions.issues);
      return reply({ token: `fixture-app-${data.permissions.issues}`, expires_at: new Date(Date.now() + 240_000).toISOString(), permissions: { metadata: 'read', ...data.permissions } });
    }
    if (!options.personal) assert.match(auth ?? '', /^Bearer fixture-app-(read|write)$/);
    if (route === '/installation/repositories') return reply({ total_count: 1, repositories: [repository] });
    if (!options.personal) assert.equal(auth, req?.method === 'POST' ? 'Bearer fixture-app-write' : 'Bearer fixture-app-read');
    if (route === prefix) return reply(repository);
    if (decodeURIComponent(route) === `/users/${bot.login}`) return reply(bot);
    if (route === `${prefix}/labels`) return reply(policyNames.map(name => ({ name })));
    if (route === `${prefix}/git/commits/${commit}`) return reply({ sha: commit, tree: { sha: tree } });
    if (route === `${prefix}/git/trees/${tree}`) return reply({ sha: tree, truncated: false, tree: [{ path: 'evidence.txt', sha: blob, type: 'blob', mode: '100644' }] });
    if (route === `${prefix}/git/blobs/${blob}`) return reply({ sha: blob, size: text.length, encoding: 'base64',
      content: (toggles.corruptBlob ? Buffer.alloc(text.length) : text).toString('base64') });
    if (route === `${prefix}/issues`) {
      polls.push(url.searchParams.get('since')!);
      const all = [...rows.values()];
      return reply(toggles.capped ? Array.from({ length: 30 }, () => all[0]) : toggles.duplicate ? all.flatMap(row => [row, row]) : all);
    }
    const match = /^\/repos\/fixture\/triage\/issues\/(\d+)(?:\/(labels|comments))?$/.exec(route);
    assert.ok(match, `unexpected fixture path: ${route}`);
    const number = Number(match[1]), row = rows.get(number);
    assert.ok(row);
    if (!match[2]) { await toggles.beforeIssueRead?.(row); return reply(row); }
    const current = comments.get(number) ?? [];
    if (req?.method !== 'POST') {
      if (toggles.hideComments) return new Response('PRIVATE_UPSTREAM_ERROR', { status: 403 });
      return reply(current);
    }
    if (toggles.rejectPost === number) return new Response(null, { status: 429, headers: { 'retry-after': '360' } });
    if (toggles.ambiguousPost) return new Response(null, { status: 503 });
    if (match[2] === 'labels') {
      effects.push({ number, name: data.labels[0] }); row.labels.push({ name: data.labels[0] }); row.updated_at = updated();
      return reply(row.labels);
    }
    const comment = { id: 1000 + current.length, user: bot, body: data.body };
    effects.push({ number, name: 'reply' }); comments.set(number, [...current, comment]); row.updated_at = updated();
    if (toggles.loseResponse) throw new Error('response lost');
    return reply(comment);
  };
  const ports: TriagePorts = { fetch, fixtureState: true, now: () => now,
    env: { ...(options.personal ? { GH_TOKEN: personalToken } : { NIGHTCREW_TRIAGE_APP_KEY: fixturePem }), NIGHTCREW_TRIAGE_WORKER_TOKEN: workerToken } };
  const write = () => writeFile(file, JSON.stringify(config));
  return { issue, rows, stateDir, settings, config, effects, mint, polls, asks, comments, toggles, write, updated, ports,
    advance: (ms: number) => { now += ms; },
    async run(afterDispatch?: TriagePorts['afterDispatch']) { await write(); await main(['run', '--config', file, '--once'], { triagePorts: { ...ports, afterDispatch } }); },
    async report(): Promise<ReturnType<TriageJournal['report']>> {
      let output = '';
      await main(['report', '--config', file], { triagePorts: { fixtureState: true }, print: line => { output = line; } });
      return JSON.parse(output);
    },
    close: () => rm(root, { recursive: true, force: true }),
  };
}
