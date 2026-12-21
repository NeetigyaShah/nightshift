import assert from 'node:assert/strict';
import { test } from 'node:test';
import { overlayFailure, requireOverlayOnly, routeReceipt } from '../src/repair.ts';

const base = 'a'.repeat(40), sha = 'b'.repeat(40), evidence = 'sha256:' + 'c'.repeat(64);
const envelope = { protocol: 'nightcrew-v1', isolated: true, network: 'denied', secrets: 'none', production: 'denied', treeStopped: true, stdout: '', stderr: '' };
const receipt = (code: number, result: Record<string, unknown>) => ({ ...envelope, code, result });
const pass = (extra: Record<string, unknown> = {}) => ({ sha, scenario: 'seat-page', expected: '2', observed: '2', evidence, passed: true, ...extra });
const fail = (extra: Record<string, unknown> = {}) => ({ sha: base, scenario: 'seat-count', expected: '2', observed: '3', evidence, passed: false, failureKind: 'assertion', ...extra });

test('a route passes only with matching expected/observed bound to this SHA and route', () => {
  assert.equal(routeReceipt(receipt(0, pass({ route: '/seats' })), sha, '/seats'), `route /seats: seat-page: 2 / 2 [${evidence}]`);
  for (const [name, bad] of Object.entries({
    'other route': pass({ route: '/other' }), 'no route': pass(), 'other sha': pass({ route: '/seats', sha: base }),
    'observed differs while claiming pass': pass({ route: '/seats', observed: '3' }),
    'claims failure kind': pass({ route: '/seats', failureKind: 'assertion' }),
    'unexpected field': pass({ route: '/seats', raw: 'dump' }),
    'oversized observation': pass({ route: '/seats', expected: 'x'.repeat(501), observed: 'x'.repeat(501) }),
    'empty evidence': pass({ route: '/seats', evidence: ' ' }),
  })) assert.throws(() => routeReceipt(receipt(0, bad), sha, '/seats'), /./, name);
  assert.throws(() => routeReceipt(receipt(0, pass({ route: '/seats', passed: false })), sha, '/seats'));
});

test('a route assertion failure names the route and difference; a faked or infrastructure failure does not', () => {
  const failed = { ...fail({ sha, route: '/seats' }) };
  assert.throws(() => routeReceipt(receipt(1, failed), sha, '/seats'), /route \/seats: seat-count \(expected 2; observed 3\)/);
  assert.throws(() => routeReceipt(receipt(1, { ...failed, observed: '2' }), sha, '/seats'), /no observed difference/);
  assert.throws(() => routeReceipt(receipt(1, { ...failed, failureKind: undefined }), sha, '/seats'), /not positively proven/);
  assert.throws(() => routeReceipt(receipt(2, failed), sha, '/seats'), /not positively proven/);
  assert.throws(() => routeReceipt({ ...receipt(0, pass({ route: '/seats' })), isolated: false }, sha, '/seats'), /Invalid sandbox receipt/);
});

test('test-only overlay proves the regression test only by failing an assertion on the exact base', () => {
  assert.deepEqual(overlayFailure(receipt(1, fail()), base), { scenario: 'seat-count', line: `seat-count: 2 / 3 [${evidence}]` });
  assert.throws(() => overlayFailure(receipt(0, { ...fail(), passed: true, observed: '2', failureKind: undefined }), base), /does not fail on the pinned base/);
  assert.throws(() => overlayFailure(receipt(1, fail({ sha })), base), /pinned base/);
  assert.throws(() => overlayFailure(receipt(1, fail({ failureKind: 'timeout' })), base), /reproducible assertion/);
  assert.throws(() => overlayFailure(receipt(1, fail({ observed: '2' })), base), /reproducible assertion/);
  assert.throws(() => overlayFailure(receipt(137, fail()), base), /reproducible assertion/);
  assert.throws(() => overlayFailure(receipt(1, { ...fail(), evidence: undefined }), base));
});

test('base overlay may contain exactly the unstaged regression test paths and no other dirt', () => {
  const paths = ['test/seats.test.ts', 'test/new.test.ts'];
  requireOverlayOnly(' M test/seats.test.ts\0?? test/new.test.ts\0', paths);
  requireOverlayOnly('?? test/new.test.ts\0 M test/seats.test.ts\0', paths);
  for (const [name, bad] of Object.entries({
    clean: '', missing: ' M test/seats.test.ts\0', extra: ' M test/seats.test.ts\0?? test/new.test.ts\0?? src/seats.ts\0',
    staged: 'M  test/seats.test.ts\0?? test/new.test.ts\0', deleted: ' D test/seats.test.ts\0?? test/new.test.ts\0',
    renamed: 'R  test/old.ts\0test/seats.test.ts\0?? test/new.test.ts\0', duplicate: ' M test/seats.test.ts\0 M test/seats.test.ts\0',
  })) assert.throws(() => requireOverlayOnly(bad, paths), /./, name);
});
