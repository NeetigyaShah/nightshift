// Real Tirion against the real broker and a fake model: set NIGHTCREW_TIRION to an absolute Tirion binary.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect, createServer as createTcp, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fixedAskArgs } from '../src/issue-triage-tirion.ts';
import { openBroker } from '../src/triage-worker-broker.ts';
import { gatewayProfile } from '../src/triage-worker-profile.ts';

const tirion = process.env.NIGHTCREW_TIRION;
test('the installed Tirion completes the fixed Ask through the broker', { skip: !tirion && 'NIGHTCREW_TIRION not set', timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'nightcrew-tirion-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const answer = { classification: { value: 'undetermined', citations: [] }, labels: [], answers: [] };
  const upstream: Record<string, unknown>[] = [];
  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    upstream.push(JSON.parse(raw));
    const chunk = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1,
      model: 'fixture/model', choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    res.setHeader('content-type', 'text/event-stream');
    res.end(chunk({ role: 'assistant', content: JSON.stringify(answer) }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => model.close());
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\nightcrew-${randomUUID()}` : join(root, 'model.sock');
  const broker = await openBroker(pipe, { url: new URL(`http://127.0.0.1:${(model.address() as AddressInfo).port}/chat/completions`), model: 'fixture/model' },
    AbortSignal.timeout(50_000), 2);
  t.after(() => broker.close());
  const bridge = createTcp(client => {
    const peer = connect(pipe);
    client.on('error', () => peer.destroy()); peer.on('error', () => client.destroy());
    client.pipe(peer).pipe(client);
  }).listen(0, '127.0.0.1');
  await once(bridge, 'listening');
  t.after(() => bridge.close());
  await mkdir(join(root, 'config'));
  await writeFile(join(root, 'config', 'user-settings.toml'),
    gatewayProfile('fixture/model').replace(':8765', `:${(bridge.address() as AddressInfo).port}`));
  // The OS sandbox is proven on the Linux worker, not by this wire-contract test.
  const args = fixedAskArgs().map(arg => arg === 'required' ? 'best-effort' : arg);
  const child = spawn(tirion!, args, { cwd: root, env: { ...process.env, TIRION_HOME: root } });
  let out = '';
  child.stdout.on('data', data => { out += data; });
  child.stderr.resume();
  child.stdin.end('Return structured output.');
  const [code] = await once(child, 'close');
  assert.equal(code, 0, out);
  const receipt = JSON.parse(out);
  assert.equal(receipt.outcome.status, 'completed');
  assert.deepEqual(receipt.structured_output, answer);
  assert.equal(upstream.length, 1);
  assert.equal(broker.used(), true);
});
