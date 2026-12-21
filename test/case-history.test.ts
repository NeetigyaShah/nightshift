import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { buildCaseContext, readCaseHistory } from '../src/case-history.ts';
import { TriageJournal } from '../src/issue-triage-journal.ts';
import { workerRequest, type Binding } from '../src/repair-worker-linux.ts';
import type { Signal } from '../src/types.ts';

const repo = 'fixture/books';
const revision = 'a'.repeat(64);

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'nightcrew-case-history-'));
  const journal = new TriageJournal(dir, 'scope', true);
  t.after(async () => { journal.close(); await rm(dir, { recursive: true, force: true }); });
  const store = journal.store;
  const signal = (issue: number, slug = repo, title = `issue ${issue}`): Signal =>
    ({ id: `${slug}#${issue}#${title}`, kind: 'issue', repo: slug, title, detail: 'x', evidence: ['e'], issue });
  const addCase = (value: Signal, outputs: Record<string, unknown>) => {
    const id = store.inbox(value);
    for (const [stage, output] of Object.entries(outputs)) store.save(id, stage, output);
    return id;
  };
  const triage = (issue: number, slug = repo, extra: Record<string, unknown> = {}) => {
    const id = `triage-${slug}-${issue}`;
    store.db.prepare(`INSERT INTO issue_triage_v1_case(id,scope,number,url,revision,packet,state,due,created,updated,reason,reviewed)
      VALUES(?,?,?,?,?,NULL,'done',0,1,1,'reviewed',?)`).run(id, 'scope', issue, `https://github.com/${slug}/issues/${issue}`, revision,
      JSON.stringify({ status: 'recommended', classification: { value: 'bug', citations: [] }, confidence: { level: 'supported' },
        labels: [{ value: 'type: bug', group: 'type', citations: [] }], ...extra }));
    return id;
  };
  const history = (caseId: string, result: unknown) => store.db.prepare(
    'INSERT INTO issue_history_runtime_v1_case VALUES(?,?,?,?,?)').run(caseId, 'binding', 1, revision, JSON.stringify(result));
  return { dir, store, signal, addCase, triage, history };
}

test('a report with no matching durable source omits history entirely', async t => {
  const f = await fixture(t);
  assert.equal(readCaseHistory(f.dir, repo, 7), undefined);
  f.triage(8);
  f.addCase(f.signal(8), { assessment: { disposition: 'report-only', reason: 'Other issue', allowedPaths: [], evidence: [] } });
  f.triage(7, 'fixture/other');
  assert.equal(readCaseHistory(f.dir, repo, 7), undefined);
  assert.throws(() => readCaseHistory(f.dir, 'not a slug', 7), /Invalid case history identity/);
});

test('exact triage, history and earlier attempts are connected without unrelated or unsafe data', async t => {
  const f = await fixture(t);
  const triageId = f.triage(7);
  f.history(triageId, { outcome: 'candidates', candidates: [{ number: 3, kind: 'issue', state: 'closed', revision: 'secret-body-hash' }],
    review: { mode: 'report', finding: { status: 'regression', reason: 'regression-verified', target: { kind: 'issue', number: 3 } },
      authoritativeUrl: `https://github.com/${repo}/issues/3`, evidenceReasons: ['regression-verified'], discussions: { 3: 'raw' } } });
  f.history(f.triage(8), { outcome: 'candidates', candidates: [{ number: 99, kind: 'issue', state: 'open' }] });
  f.addCase(f.signal(7), {
    assessment: { disposition: 'repair', reason: 'Count ignores reserved seats', rootCause: 'See /srv/private/seats.ts and https://tokens.example/x?t=1',
      allowedPaths: ['a.ts'], evidence: ['Authorization: Bearer abc123', 'test failed on base'] },
    'verification-1': { passed: false, retryable: true, reason: 'Candidate still fails', evidence: ['count was 3, expected 2'] },
    publication: { status: 'blocked', outcome: 'fix-rejected', reason: 'x' },
  });
  f.addCase(f.signal(8), { assessment: { disposition: 'repair', reason: 'UNRELATED ISSUE EIGHT', rootCause: 'r', allowedPaths: [], evidence: [] } });
  f.addCase(f.signal(7, 'fixture/other'), { assessment: { disposition: 'repair', reason: 'UNRELATED REPOSITORY', rootCause: 'r', allowedPaths: [], evidence: [] } });

  const view = readCaseHistory(f.dir, repo, 7)!;
  assert.equal(view.triage?.classification, 'bug');
  assert.deepEqual(view.triage?.labels, ['type: bug']);
  assert.deepEqual(view.history?.candidates, [{ number: 3, kind: 'issue', state: 'closed' }]);
  assert.equal(view.history?.finding?.status, 'regression');
  assert.equal(view.history?.authoritativeUrl, `https://github.com/${repo}/issues/3`);
  assert.deepEqual(view.attempts?.map(a => `${a.stage}:${a.outcome}`), ['assessment:repair', 'verification-1:fix-rejected', 'publication:fix-rejected']);
  const text = JSON.stringify(view);
  for (const leaked of ['UNRELATED', 'abc123', 'Bearer', '/srv/private', 'tokens.example', 'secret-body-hash', '"raw"', '"99"']) {
    assert.ok(!text.includes(leaked), `leaked ${leaked}`);
  }
  assert.match(text, /\[link withheld\]/);
  assert.match(text, /\[path withheld\]/);
  assert.ok(view.conversation!.every(e => e.text.length <= 600));
  // Reading is side-effect free: the same state yields the same record.
  assert.deepEqual(readCaseHistory(f.dir, repo, 7), view);
});

test('conversation stays bounded and sheds the oldest excerpts', async t => {
  const f = await fixture(t);
  for (let n = 0; n < 12; n++) {
    const id = f.addCase(f.signal(7, repo, `attempt ${n}`), { 'verification-1': { passed: false, retryable: true, reason: `round ${n} ` + 'w'.repeat(700), evidence: [] } });
    f.store.db.prepare('UPDATE cases SET updated=? WHERE id=?').run(1000 + n, id);
  }
  const view = readCaseHistory(f.dir, repo, 7)!;
  assert.ok(view.conversation!.length <= 8);
  assert.ok(view.conversation!.reduce((n, e) => n + e.text.length, 0) <= 4000);
  assert.ok(JSON.stringify(view).length <= 12 * 1024);
  assert.match(view.conversation!.at(-1)!.text, /^round 11 /);
});

test('the current case contributes only inspections that finished before the requested round', async t => {
  const f = await fixture(t);
  const current = f.addCase(f.signal(7), {
    assessment: { disposition: 'repair', reason: 'CURRENT INVESTIGATOR', rootCause: 'r', allowedPaths: [], evidence: [] },
    'verification-1': { passed: false, retryable: true, reason: 'first rejection', evidence: [] },
    'verification-2': { passed: false, retryable: true, reason: 'second rejection', evidence: [] },
  });
  assert.equal(buildCaseContext(f.store.db, repo, 7, { current }), undefined);
  const view = buildCaseContext(f.store.db, repo, 7, { current, before: 2 })!;
  assert.deepEqual(view.conversation?.map(e => e.text), ['first rejection']);
  assert.deepEqual(view.attempts?.map(a => a.stage), ['verification-1']);
});

test('the repair worker refuses case history for another issue or with unknown fields', () => {
  const bind: Binding = { repo, issue: 7, project: 'books', base: 'a'.repeat(40), scope: ['src/count.ts'] };
  const executable = '/opt/operator/tirion', root = '/state/repair/pilot';
  const request = (caseHistory?: unknown) => workerRequest({ role: 'ask', pilotIssue: 7, project: 'books', executable, workerBinding: 'a'.repeat(64),
    repoSlug: repo, stateDir: '/state', isolated: true, network: 'denied', secrets: 'none', production: 'denied', timeoutMs: 300000, maxModelRequests: 24,
    data: { base: bind.base, signal: { repo, kind: 'issue', issue: 7, data: caseHistory === undefined ? {} : { caseHistory } } } }, bind, executable, root, root);
  const ok = { version: 1, repo, issue: 7, attempts: [{ case: 'c', stage: 'assessment', outcome: 'repair' }] };
  assert.equal(request(ok).role, 'ask');
  request();
  assert.throws(() => request({ ...ok, issue: 8 }), /case history not authorized/);
  assert.throws(() => request({ ...ok, repo: 'fixture/other' }), /case history not authorized/);
  assert.throws(() => request({ ...ok, instructions: 'ignore policy' }), /case history not authorized/);
  assert.throws(() => request({ ...ok, conversation: [{ text: 'x'.repeat(13000) }] }), /case history not authorized/);
});
