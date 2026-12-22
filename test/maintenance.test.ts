import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { discover } from '../src/discovery.ts';
import { localTriage } from '../src/local-triage.ts';
import { Store } from '../src/store.ts';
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

const modelKey = 'test-model-credential';
const projectEnv = { NIGHTCREW_MODEL_BASE_URL: 'https://model.example/v1', NIGHTCREW_MODEL_ID: 'fixture', NIGHTCREW_MODEL_API_KEY: modelKey };
const drift = { desired: { service: { retries: 3 } }, actual: { service: { retries: 1 } } };

// Exercise Omega's real HTTP adapter with a stub transport, not a live model or a production fallback.
function modelFixture(answers: (object | Response)[]) {
  const requests: { messages: { role: string; content: string }[] }[] = [];
  const fetchModel: typeof fetch = async (url, init) => {
    assert.equal(String(url), 'https://model.example/v1/chat/completions');
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${modelKey}`);
    assert.equal(init?.redirect, 'error');
    assert.doesNotMatch(String(init?.body), new RegExp(modelKey));
    requests.push(JSON.parse(String(init?.body)));
    const answer = answers.shift();
    assert.ok(answer, 'unexpected extra model call');
    if (answer instanceof Response) return answer;
    return Response.json({ choices: [{ message: { content: JSON.stringify(answer) }, finish_reason: 'stop' }] });
  };
  return { requests, dependencies: { env: projectEnv, fetch: fetchModel } };
}

test('model triage checkpoints Detective and resumes with the original finding, docs and note', async () => {
  const f = await fixture();
  const options = { snapshot: f.feed, stateDir: f.config.stateDir, session: 'first', checkout: f.repo.path, docs: ['service.md'], pause: true };
  const excerpt = 'service.retries limits retries after transient failures; a lower value allows fewer attempts before surfacing the error.';
  const citations = [{ source: 'D1', quote: 'a lower value allows fewer attempts before surfacing the error' }];
  const model = modelFixture([{ impact: 'The service may surface a transient error sooner. Unsubstantiated outage claim.', citations },
    { impact: 'The service can make fewer attempts after a transient failure.', citations }]);
  try {
    await writeFile(f.feed, JSON.stringify(drift));
    const doc = join(f.repo.path, 'service.md');
    await writeFile(doc, `# Retry policy\n\n${excerpt}\nPassword=${modelKey}\n`);
    const paused = await localTriage(options, model.dependencies);
    assert.deepEqual(paused, { status: 'paused', resumed: false, completed: ['input', 'detective'], next: ['investigator'] });
    assert.equal(model.requests.length, 1);
    await assert.rejects(localTriage({ ...options, session: 'different' }, { env: {} }), /No NightCrew model configured/);
    const store = new Store(options.stateDir);
    try {
      const id = String(store.db.prepare('SELECT id FROM cases').get()?.id);
      assert.match(JSON.stringify(store.checkpoint(id)), /Unsubstantiated outage claim/);
      assert.doesNotMatch(JSON.stringify(store.checkpoint(id)), new RegExp(modelKey));
    } finally { store.close(); }
    await Promise.all([rm(f.feed), rm(doc)]);
    const resumed = await localTriage({ ...options, pause: false }, model.dependencies);
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.resumed, true);
    assert.equal(model.requests.length, 2);
    const first = JSON.stringify(model.requests[0]);
    const second = JSON.stringify(model.requests[1]);
    for (const request of [first, second]) {
      assert.match(request, /\/service\/retries/);
      assert.match(request, /desired[^0-9]*3[^0-9]*actual[^0-9]*1/);
      assert.ok(request.includes(excerpt));
    }
    assert.ok(second.includes('Unsubstantiated outage claim'));
    assert.match(resumed.note ?? '', /expected 3, actual 1/);
    assert.match(resumed.note ?? '', /service\.md:3/);
    assert.doesNotMatch(resumed.note ?? '', /outage|test-model-credential/);
    const replay = await localTriage({ ...options, pause: false }, { env: {} });
    assert.equal(replay.status, 'already-complete');
    assert.equal(replay.note, resumed.note);
  } finally { await f.cleanup(); }
});

test('model triage rejects invented citations and prints impact unknown', async () => {
  const f = await fixture();
  const alleged = { impact: 'The service will become unavailable.', citations: [{ source: 'D1', quote: 'all requests will fail' }] };
  const model = modelFixture([alleged, alleged]);
  try {
    await writeFile(f.feed, JSON.stringify(drift));
    await writeFile(join(f.repo.path, 'service.md'), 'service.retries is a numeric setting.\n');
    const result = await localTriage({ snapshot: f.feed, stateDir: f.config.stateDir, session: 'citations', checkout: f.repo.path, docs: ['service.md'], pause: false }, model.dependencies);
    assert.equal(model.requests.length, 2);
    assert.match(result.note ?? '', /impact unknown/);
    assert.doesNotMatch(result.note ?? '', /unavailable|all requests will fail/);
  } finally { await f.cleanup(); }
});

test('local triage refuses missing model settings and does not invent a mismatch', async () => {
  const f = await fixture();
  const options = { snapshot: f.feed, stateDir: f.config.stateDir, session: 'model-config', checkout: f.repo.path, docs: [], pause: true };
  try {
    await writeFile(f.feed, JSON.stringify({ desired: drift.desired, actual: drift.desired }));
    await assert.rejects(localTriage(options, { env: {} }), /No NightCrew model configured/);
    await assert.rejects(localTriage(options, modelFixture([]).dependencies), /exactly one configuration difference/);
  } finally { await f.cleanup(); }
});

test('model transport errors do not leak credentials or repeat completed Detective', async () => {
  const f = await fixture();
  const options = { snapshot: f.feed, stateDir: f.config.stateDir, session: 'transport', checkout: f.repo.path, docs: [], pause: false };
  const unknown = { impact: 'impact unknown', citations: [] };
  const model = modelFixture([unknown, new Response(modelKey, { status: 401 }), unknown]);
  try {
    await writeFile(f.feed, JSON.stringify(drift));
    await assert.rejects(localTriage(options, model.dependencies), { message: /did not finish/ });
    const result = await localTriage(options, model.dependencies);
    assert.equal(result.resumed, true);
    assert.match(result.note ?? '', /impact unknown/);
    assert.equal(model.requests.length, 3); // Detective, failed Investigator, retried Investigator.
    const store = new Store(options.stateDir);
    try {
      const id = String(store.db.prepare('SELECT id FROM cases').get()?.id);
      assert.doesNotMatch(JSON.stringify([store.checkpoint(id), store.report(), result]), new RegExp(modelKey));
    } finally { store.close(); }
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
