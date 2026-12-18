import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { discover } from '../src/discovery.ts';
import { publish } from '../src/publisher.ts';
import type { Assessment, Config, RepoConfig, Signal } from '../src/types.ts';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'nightcrew-maintenance-'));
  const checkout = join(root, 'checkout');
  await mkdir(checkout);
  const feed = join(root, 'snapshot.json');
  const repo: RepoConfig = {
    slug: 'NeetigyaShah/nightshift', path: checkout,
    enabled: ['config'], feeds: { config: feed },
  };
  const config: Config = { stateDir: join(root, 'state'), repos: [repo], publish: false };
  return { root, feed, repo, config, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const assessment: Assessment = {
  disposition: 'repair', reason: 'Nested setting differs',
  allowedPaths: ['settings.json'], evidence: ['Operator snapshot comparison'],
};
const signal: Signal = {
  id: 'local-config-case', kind: 'config', repo: 'NeetigyaShah/nightshift',
  title: 'Configuration drift', detail: 'Local fixture only', evidence: ['JSON Pointer /service/retries'],
};

test('identical nested configuration snapshots produce no repair candidate', async () => {
  const f = await fixture();
  try {
    await writeFile(f.feed, JSON.stringify({
      desired: { service: { retries: 3, regions: ['local'] } },
      actual: { service: { regions: ['local'], retries: 3 } },
    }));
    assert.deepEqual(await discover(f.config, f.repo), { signals: [], errors: [] });
  } finally { await f.cleanup(); }
});

test('nested configuration drift yields real path evidence without raw values', async () => {
  const f = await fixture();
  try {
    // Synthetic sentinels, not credentials; neither belongs in emitted evidence.
    await writeFile(f.feed, JSON.stringify({
      desired: { service: { setting: 'desired-fixture-value' } },
      actual: { service: { setting: 'actual-fixture-value' } },
    }));
    const result = await discover(f.config, f.repo);
    assert.deepEqual(result.errors, []);
    assert.equal(result.signals.length, 1);
    const found = result.signals[0]!;
    assert.equal(found.kind, 'config');
    assert.equal(found.repo, f.repo.slug);
    assert.ok(found.evidence.some(line => line.includes('/service/setting') && line.includes('value differs')));
    assert.doesNotMatch(JSON.stringify(found), /desired-fixture-value|actual-fixture-value/);
    assert.deepEqual(await discover(f.config, f.repo), result);
  } finally { await f.cleanup(); }
});

test('config discovery preserves existing key order and delivery IDs', async () => {
  const f = await fixture();
  const digest = (serialized: string) => createHash('sha256').update(serialized).digest('hex').slice(0, 24);
  try {
    await writeFile(f.feed, JSON.stringify({
      desired: { ä: 2, z: [{ ä: 1, z: 2 }] },
      actual: { z: [{ z: 3, ä: 1 }], ä: 3 },
    }));
    const result = await discover(f.config, f.repo);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.signals.map(found => found.data?.path), ['/z', '/ä']);
    const fingerprint = digest('[true,true,[{"z":2,"ä":1}],[{"z":3,"ä":1}]]');
    const revision = digest(`{"fingerprint":"${fingerprint}","operation":"value differs","path":"/z"}`);
    assert.equal(result.signals[0]?.id, `${f.repo.slug}:config:${digest('"/z"')}:${revision}`);
  } finally { await f.cleanup(); }
});

test('publication defaults off and performs no ownership check or state writes', async () => {
  const f = await fixture();
  try {
    delete f.config.publish;
    const result = await publish(f.config, f.repo, signal, assessment, 'off-case', () => {
      assert.fail('disabled publication must not enter publisher capabilities');
    });
    assert.equal(result.status, 'recorded');
    assert.deepEqual((await readdir(f.root)).sort(), ['checkout']);
  } finally { await f.cleanup(); }
});

test('a separate unauthorized repository is refused before any capability or state access', async () => {
  const f = await fixture();
  try {
    f.config.publish = true;
    const unauthorized: RepoConfig = { ...f.repo, slug: 'unapproved/fixture' };
    const result = await publish(f.config, unauthorized, { ...signal, repo: unauthorized.slug }, assessment, 'outside-case', () => {
      assert.fail('unauthorized repository must not reach ownership callback');
    });
    assert.notEqual(result.status, 'published');
    assert.deepEqual(await readdir(f.root), ['checkout']);
  } finally { await f.cleanup(); }
});

test('failed verification cannot publish with enabled publication and revoked ownership', async () => {
  const f = await fixture();
  try {
    f.config.publish = true;
    let ownershipChecks = 0;
    const result = await publish(f.config, f.repo, signal, assessment, 'failed-case', () => {
      ownershipChecks++;
      throw new Error('Fixture publisher lease revoked');
    }, { base: 'a'.repeat(40), sha: 'b'.repeat(40), worktree: f.repo.path }, {
      passed: false, reason: 'Acceptance assertion failed', evidence: ['Fixture failure'],
    });
    assert.equal(ownershipChecks, 1);
    assert.notEqual(result.status, 'published');
    assert.deepEqual(await readdir(f.root), ['checkout']);
  } finally { await f.cleanup(); }
});
