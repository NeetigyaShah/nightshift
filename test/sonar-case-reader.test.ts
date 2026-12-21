import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createCaseEvidence, githubIssueDigests, productionCaseEvidence } from '../src/sonar-case-reader.ts';
import { reviewSonarCase } from '../src/sonar-case-admission.ts';
import { pilotCaseId, Store } from '../src/store.ts';
import type { Config } from '../src/types.ts';

const repository = 'demo/repo', base = 'a'.repeat(40), issueNumber = 7;
const ref = (c: string) => `sha256:${c.repeat(64)}`;
const pin = { repository, base, instance: 'sonar-approved', project: 'demo', sourceRef: ref('1'),
  finding: { id: 'finding-1', analysis: 'analysis-1', version: 'c'.repeat(64), state: 'open' as const, order: 1 } };

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'nightcrew-case-reader-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const config: Config = { stateDir, repos: [{ slug: repository, path: root }] };
  const store = new Store(stateDir);
  const signal = { repo: repository, kind: 'issue' as const, issue: issueNumber, id: 'delivery-7', title: 't', detail: 'd', evidence: [] };
  const canonicalCase = store.inbox(signal, true);
  store.close();
  const settings = { issue: { number: issueNumber, state: 'open', title: 'Same defect', body: 'PRIVATE_BODY',
    updated_at: '2026-01-02T00:00:00Z', user: { login: 'reporter' }, labels: [{ name: 'bug' }],
    repository_url: `https://api.github.com/repos/${repository}` } as Record<string, unknown>, status: 200, redirect: false };
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    if (settings.redirect) return new Response(null, { status: 302 });
    return new Response(JSON.stringify(settings.issue), { status: settings.status });
  };
  const digests = () => githubIssueDigests(repository, issueNumber, settings.issue)!;
  const receipt = (changes: Record<string, unknown> = {}) => ({ version: 1, reviewer: 'operator', reviewedAt: '2026-01-03T00:00:00Z',
    verdict: 'same-cause', repository, base, canonicalCase, caseSignalId: 'delivery-7', issueNumber,
    issueVersion: digests().version, issueSourceRef: digests().sourceRef,
    finding: { instance: pin.instance, project: pin.project, id: pin.finding.id, analysis: pin.finding.analysis,
      version: pin.finding.version, sourceRef: pin.sourceRef }, causeRef: ref('9'), ...changes });
  const write = async (value: unknown = receipt()) => {
    const file = join(stateDir, 'sonar-cause.json');
    await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
    await chmod(file, 0o600);
  };
  await write();
  const env = { GH_TOKEN: 'fixture-token' } as NodeJS.ProcessEnv;
  const evidence = () => createCaseEvidence(config, env, fetcher)!;
  const review = async (e = evidence()) => {
    const store = new Store(stateDir);
    try { return await reviewSonarCase(store, pin, e, async () => {}); } finally { store.close(); }
  };
  return { config, settings, calls, write, receipt, evidence, review, canonicalCase, env, fetcher, stateDir };
}

test('receipt, authenticated issue read and stored case produce an admissible review', async t => {
  const f = await fixture(t);
  const result = await f.review();
  assert.ok(!('reason' in result), JSON.stringify(result));
  assert.equal(result.target.canonicalCase, pilotCaseId(repository, issueNumber));
  assert.equal(result.target.generation, 0);
  assert.equal(result.receipt.refs[2], ref('9'));
  assert.equal(f.calls.length >= 3, true);
  for (const call of f.calls) {
    assert.equal(call.url, `https://api.github.com/repos/${repository}/issues/${issueNumber}`);
    assert.equal(call.init?.redirect, 'error');
    assert.equal(call.init?.method, 'GET');
    assert.equal(new Headers(call.init?.headers).get('authorization'), 'Bearer fixture-token');
  }
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_BODY|fixture-token/);
});

test('pin version, instance, source or finding mismatch yields no case', async t => {
  const f = await fixture(t);
  const e = f.evidence();
  for (const changed of [{ finding: { ...pin.finding, version: 'd'.repeat(64) } }, { instance: 'other' }, { project: 'other' },
    { sourceRef: ref('2') }, { base: 'b'.repeat(40) }, { finding: { ...pin.finding, id: 'finding-2' } }, { finding: { ...pin.finding, analysis: 'analysis-2' } }]) {
    assert.equal(await e.readCase({ ...pin, ...changed }), undefined, JSON.stringify(changed));
  }
  assert.equal(f.calls.length, 0);
});

test('issue edits, state changes, reopen/close and outages refuse; receipt edits revoke', async t => {
  const scenarios: Record<string, (f: Awaited<ReturnType<typeof fixture>>) => Promise<void> | void> = {
    body: f => { f.settings.issue.body = 'edited'; },
    title: f => { f.settings.issue.title = 'edited'; },
    labels: f => { f.settings.issue.labels = []; },
    closed: f => { f.settings.issue.state = 'closed'; },
    'pull-request': f => { f.settings.issue.pull_request = {}; },
    'wrong-number': f => { f.settings.issue.number = 8; },
    'wrong-repo': f => { f.settings.issue.repository_url = 'https://api.github.com/repos/other/repo'; },
    refused: f => { f.settings.status = 403; },
    redirect: f => { f.settings.redirect = true; },
    'receipt-deleted': f => rm(join(f.stateDir, 'sonar-cause.json')),
    'receipt-other-cause': f => f.write(f.receipt({ causeRef: ref('1') })),
    'receipt-extra-key': f => f.write({ ...f.receipt(), note: 'trust me' }),
    'receipt-not-json': f => f.write('{'),
    'receipt-other-verdict': f => f.write(f.receipt({ verdict: 'uncertain' })),
    'receipt-other-case': f => f.write(f.receipt({ canonicalCase: pilotCaseId(repository, 8) })),
    'receipt-signal': f => f.write(f.receipt({ caseSignalId: 'other' })),
    'receipt-unconfigured-repo': f => { f.config.repos[0]!.slug = 'other/repo'; },
  };
  for (const [name, change] of Object.entries(scenarios)) {
    await t.test(name, async () => {
      const f = await fixture(t);
      await change(f);
      const result = await f.review();
      assert.ok('reason' in result, name);
      assert.notEqual(result.reason, undefined);
    });
  }
});

test('a change between the two reads is caught on the repeat read', async t => {
  const f = await fixture(t);
  const e = f.evidence();
  const first = await e.readCase(pin);
  assert.ok(first);
  f.settings.issue.body = 'edited after review';
  assert.equal(await e.readCase(pin), undefined);
  f.settings.issue.body = 'PRIVATE_BODY';
  const store = new Store(f.stateDir);
  store.db.prepare('UPDATE cases SET generation=generation+1 WHERE id=?').run(f.canonicalCase);
  store.close();
  assert.equal((await e.readCase(pin))?.generation, 1); // reflects the stored case, so the admission snapshot changes
  const store2 = new Store(f.stateDir);
  store2.db.prepare('DELETE FROM cases WHERE id=?').run(f.canonicalCase);
  store2.close();
  assert.equal(await e.readCase(pin), undefined);
});

test('different-cause verdict is surfaced, never promoted', async t => {
  const f = await fixture(t);
  await f.write(f.receipt({ verdict: 'different-cause' }));
  const result = await f.review();
  assert.deepEqual(result, { reason: 'different-cause' });
});

test('no authority without GH_TOKEN or a protected receipt, and ports restart cleanly', async t => {
  const f = await fixture(t);
  assert.equal(createCaseEvidence(f.config, {}, f.fetcher), undefined);
  assert.equal(createCaseEvidence(f.config, { GH_TOKEN: 'bad token\n' }, f.fetcher), undefined);
  assert.equal(createCaseEvidence(f.config, f.env, f.fetcher) !== undefined, true);
  if (process.platform !== 'win32') {
    await chmod(join(f.stateDir, 'sonar-cause.json'), 0o666);
    assert.equal(createCaseEvidence(f.config, f.env, f.fetcher), undefined);
    await chmod(join(f.stateDir, 'sonar-cause.json'), 0o600);
  }
  await f.write('x'.repeat(20_000));
  assert.equal(createCaseEvidence(f.config, f.env, f.fetcher), undefined);
  const saved = process.env.GH_TOKEN;
  delete process.env.GH_TOKEN;
  try { assert.equal(productionCaseEvidence(f.config), undefined); } finally { if (saved !== undefined) process.env.GH_TOKEN = saved; }
  // A fresh reader over the same state (restart) reaches the same decision.
  await f.write();
  assert.ok(!('reason' in await f.review(createCaseEvidence(f.config, f.env, f.fetcher))));
});
