import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { attemptJournal, reconcileAttempt, recoverModelCalls, type Binding, type Launch } from '../src/repair-worker-linux.ts';

const bind: Binding = { repo: 'fixture/books', issue: 3, project: 'books', base: 'a'.repeat(40), scope: ['src/count.ts', 'src/other.ts'] };
const receipt = { session_id: 'sess_recovery', outcome: { status: 'completed' }, exit_classification: 'success',
  vortex: { status: 'passed' as const, project: 'books', diffSha256: 'b'.repeat(64), evidenceRef: 'sha256:' + 'c'.repeat(64) } };
const edits = [{ path: 'src/count.ts', content: 'export const count = () => 0;\n' }, { path: 'src/other.ts', content: 'export const other = 1;\n' }];

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nightcrew-recovery-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktree = join(root, 'case');
  mkdirSync(join(worktree, 'src'), { recursive: true });
  const journal = () => attemptJournal(join(root, 'case.session.json'), 'identity');
  const stopped: string[] = [];
  const stop = async (name: string) => { stopped.push(name); };
  const write = (edit: { path: string; content: string }) => writeFileSync(join(worktree, edit.path), edit.content);
  return { worktree, journal, stop, stopped, write };
}
const dispatch = async (f: ReturnType<typeof fixture>) => {
  const attempt = await f.journal().start();
  await attempt.prepared('d'.repeat(64));
  return attempt;
};

test('a crash before any patch was recorded never replays or invents a repair', async t => {
  const f = fixture(t);
  await dispatch(f);
  await assert.rejects(reconcileAttempt(f.journal(), f.stop, bind, f.worktree), /no second edit/);
  assert.equal(f.stopped.length, 1, 'The recorded container is always stopped');
});

test('a crash after the patch was recorded but before it was applied holds for the operator', async t => {
  const f = fixture(t);
  const attempt = await dispatch(f);
  await attempt.preparePatch(receipt, edits);
  await assert.rejects(reconcileAttempt(f.journal(), f.stop, bind, f.worktree), /not fully applied/);
});

test('a half-applied patch is refused instead of finished or restarted', async t => {
  const f = fixture(t);
  const attempt = await dispatch(f);
  await attempt.preparePatch(receipt, edits);
  f.write(edits[0]!);
  await assert.rejects(reconcileAttempt(f.journal(), f.stop, bind, f.worktree), /not fully applied/);
});

test('a fully applied patch returns the original proof, and a tampered file does not', async t => {
  const f = fixture(t);
  const attempt = await dispatch(f);
  await attempt.preparePatch(receipt, edits);
  edits.forEach(f.write);
  assert.deepEqual(await reconcileAttempt(f.journal(), f.stop, bind, f.worktree), receipt);
  f.write({ path: 'src/other.ts', content: 'export const other = 2;\n' });
  await assert.rejects(reconcileAttempt(f.journal(), f.stop, bind, f.worktree), /not fully applied/);
});

test('a completed journal replays its receipt only for the same project, and only once prepared', async t => {
  const f = fixture(t);
  const attempt = await dispatch(f);
  await assert.rejects(attempt.complete(), /no prepared patch/);
  await attempt.preparePatch(receipt, edits);
  await attempt.complete();
  assert.deepEqual(await reconcileAttempt(f.journal(), f.stop, bind, f.worktree), receipt);
  await assert.rejects(reconcileAttempt(f.journal(), f.stop, { ...bind, project: 'other' }, f.worktree), /Invalid durable worker result/);
});

for (const role of ['preflight', 'ask', 'review'] as const) test(`restart reconciles only the recorded ${role} owner`, async t => {
  const f = fixture(t);
  const file = join(f.worktree, 'owner.json');
  const events: string[] = [];
  let owned = '';
  const launch: Launch = async (name, _role, _input, prepared) => {
    owned = name;
    await prepared!('e'.repeat(64));
    throw Error('interrupted');
  };
  const runtime = { launch, stop: async (name: string, id?: string) => { events.push(`${name}:${id}`); } };
  const active = await recoverModelCalls(file, 'original', runtime);
  await assert.rejects(active.launch('untrusted', role, ''), /interrupted/);
  assert.match(owned, /^nc-repair-/);
  await assert.rejects(recoverModelCalls(file, 'different', runtime), /Mismatched/);
  assert.deepEqual(events, []);
  await recoverModelCalls(file, 'original', runtime);
  await recoverModelCalls(file, 'original', runtime);
  assert.deepEqual(events, [`${owned}:${'e'.repeat(64)}`]);
});

test('a journal cannot be silently replaced by a second dispatch', async t => {
  const f = fixture(t);
  await f.journal().start();
  await assert.rejects(f.journal().start());
});
