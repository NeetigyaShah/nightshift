import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { proveHistory } from '../src/issue-history-proof.ts';

function fixture(t: TestContext, bare = false) {
  const repo = mkdtempSync(join(tmpdir(), 'nightcrew proof '));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'commit.gpgSign=false', ...args], {
    encoding: 'utf8', input: '', shell: false, env: { ...process.env, GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' },
  }).trim();
  git('init', '--object-format=sha1', ...(bare ? ['--bare'] : []));
  const tree = git('mktree');
  let counter = 0;
  const commit = (...parents: string[]) => git('commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', `Fixture ${++counter}`);
  // Node itself is the native executable on all platforms. Node resolves the
  // fixture directory argument to index.js; no shell or production test seam.
  const runner = (body: string) => writeFileSync(join(repo, 'index.js'), `
    const sha = process.argv[2];
    const send = (result, reported = sha) => console.log(JSON.stringify({ sha: reported, result }));
    ${body}
  `);
  const results = (values: Record<string, string>) => runner(`send(${JSON.stringify(values)}[sha] ?? 'skip');`);
  const prove = (fix: string, base: string, limit = 10) => proveHistory(repo, fix, base, process.execPath, limit);
  return { repo, git, tree, commit, runner, results, prove };
}

test('fix proof uses trusted release refs, not tags or symbolic aliases', async t => {
  const { git, commit, results, prove } = fixture(t);
  const fix = commit(), base = commit(fix);
  results({ [fix]: 'pass', [base]: 'pass' });
  git('update-ref', 'refs/tags/arbitrary', base);
  git('symbolic-ref', 'refs/nightcrew/releases/alias', 'refs/tags/arbitrary');
  assert.deepEqual(await prove(fix, base), { status: 'already-fixed', reason: 'base-passes', fix, shipped: false });
  git('update-ref', 'refs/nightcrew/releases/one', base);
  assert.deepEqual(await prove(fix, base), { status: 'already-fixed', reason: 'base-passes', fix, shipped: true });
});

test('a bare repo yields an exact first bad with complete ordered evidence', async t => {
  const { commit, results, prove } = fixture(t, true);
  const fix = commit(), good = commit(fix), bad = commit(good), base = commit(bad);
  results({ [fix]: 'pass', [good]: 'pass', [bad]: 'fail', [base]: 'fail' });
  assert.deepEqual(await prove(fix, base, 3), { status: 'regression', reason: 'first-bad-confirmed',
    fix, shipped: false, firstBad: bad, range: [fix, base] });
  assert.deepEqual(await prove(fix, base, 2), { status: 'uncertain', reason: 'search-limit', fix, shipped: false, range: [fix, base] });
});

test('skips and multiple transitions prevent attribution', async t => {
  const { commit, results, prove } = fixture(t);
  const fix = commit(), a = commit(fix), b = commit(a), base = commit(b);
  results({ [fix]: 'pass', [a]: 'skip', [b]: 'skip', [base]: 'fail' });
  assert.deepEqual(await prove(fix, base), { status: 'uncertain', reason: 'scenario-skipped', fix, shipped: false,
    range: [fix, base], skipped: [a, b] });
  results({ [fix]: 'pass', [a]: 'fail', [b]: 'pass', [base]: 'fail' });
  assert.deepEqual(await prove(fix, base), { status: 'uncertain', reason: 'nonmonotone-history', fix, shipped: false, range: [fix, base] });
});

test('shipping is independent of base ancestry, and side-branch fixes do not establish a first-parent boundary', async t => {
  const { git, commit, results, prove } = fixture(t);
  const root = commit(), fix = commit(root), main = commit(root), merged = commit(main, fix);
  git('update-ref', 'refs/nightcrew/releases/one', fix);
  results({ [fix]: 'pass', [merged]: 'fail' });
  assert.deepEqual(await prove(fix, main), { status: 'uncertain', reason: 'fix-not-ancestor', fix, shipped: true });
  assert.deepEqual(await prove(fix, merged), { status: 'uncertain', reason: 'fix-off-first-parent', fix, shipped: true, range: [fix, merged] });
});

test('replacement commits cannot create ancestry evidence', async t => {
  const { git, commit, prove } = fixture(t);
  const fix = commit(), base = commit(), replacement = commit(fix);
  git('update-ref', `refs/replace/${base}`, replacement);
  assert.deepEqual(await prove(fix, base), { status: 'uncertain', reason: 'fix-not-ancestor', fix, shipped: false });
});

test('flaky results and invalid runner receipts fail closed without raw output', async t => {
  const { repo, commit, runner, prove } = fixture(t);
  const fix = commit(), base = commit(fix);
  runner(`
    const fs = require('node:fs');
    const path = require('node:path').join(${JSON.stringify(repo)}, 'seen-' + sha);
    if (fs.existsSync(path)) send('fail');
    else { fs.writeFileSync(path, ''); send('pass'); }
  `);
  assert.equal((await prove(fix, base)).reason, 'scenario-flaky');
  for (const body of ["send('pass', 'wrong-sha');", "send('pass'); process.exitCode = 1;",
    "console.log('PRIVATE_OUTPUT');", "console.log('x'.repeat(5000));", "send('pass'); send('pass');"]) {
    runner(body);
    assert.deepEqual(await prove(fix, base), { status: 'uncertain', reason: 'runner-invalid', fix, shipped: false });
  }
});

test('an exhausted proof deadline yields uncertainty without a culprit', async t => {
  const { commit, prove } = fixture(t);
  const fix = commit(), base = commit(fix);
  let first = true;
  t.mock.method(performance, 'now', () => {
    if (!first) return 120_000;
    first = false;
    return 0;
  });
  assert.deepEqual(await prove(fix, base), { status: 'uncertain', reason: 'proof-timeout' });
});

test('rejects non-commit objects, noncanonical hashes and relative executable paths', async t => {
  const { repo, tree, commit, prove } = fixture(t);
  const fix = commit(), base = commit(fix);
  assert.equal((await prove(tree, base)).reason, 'unverified-commit');
  assert.equal((await prove('f'.repeat(40), base)).reason, 'unverified-commit');
  assert.equal((await prove(`${fix}\n`, `${base}\n`)).reason, 'invalid-proof-input');
  assert.equal((await prove(fix, base, 0)).reason, 'invalid-proof-input');
  assert.equal((await proveHistory(repo, fix, base, 'runner', 3)).reason, 'invalid-proof-input');
});
