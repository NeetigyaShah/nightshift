// Linux only. Real Tirion, Git and test sandbox against a fake model and a local remote: set NIGHTCREW_TIRION to an absolute Tirion binary.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AutopilotGitHub } from '../src/autopilot-github.ts';
import { sandboxedTests, signedInTirion } from '../src/autopilot-host.ts';
import { runAutopilot } from '../src/autopilot.ts';
import { gatewayProfile } from '../src/triage-worker-profile.ts';

type Message = { role: string; content?: unknown };
type Request = { messages: Message[]; tools?: { function: { name: string; parameters: unknown } }[] };
const binary = process.env.NIGHTCREW_TIRION;

test('the installed Tirion takes an issue to a proven pull request', { skip: (process.platform !== 'linux' || !binary) && 'needs Linux and NIGHTCREW_TIRION', timeout: 240_000 }, async t => {
  const root = mkdtempSync(join(homedir(), 'nightcrew-live-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const clone = join(root, 'repo'), remote = join(root, 'remote.git'), hidden = join(root, 'private');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  for (const path of [join(clone, 'src'), join(clone, 'test'), remote, hidden, join(root, 'tirion', 'config')]) mkdirSync(path, { recursive: true });
  writeFileSync(join(clone, 'test/README.md'), 'Tests\n');
  writeFileSync(join(hidden, 'secrets.json'), 'fixture-private-value');
  writeFileSync(join(clone, 'src/add.mjs'), 'export const add = (a, b) => a - b;\n');
  writeFileSync(join(clone, 'run.mjs'), `import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
if (Object.keys(networkInterfaces()).some(name => name !== 'lo') || existsSync(${JSON.stringify(join(hidden, 'secrets.json'))})) throw new Error('not sealed');
if (existsSync('test/add.test.mjs')) await import('./test/add.test.mjs');\n`);
  // Stands in for the model's edit, so it runs through Tirion's own required shell sandbox.
  writeFileSync(join(clone, 'edit.mjs'), `import { writeFileSync } from 'node:fs';
writeFileSync('src/add.mjs', 'export const add = (a, b) => a + b;\\n');
writeFileSync('test/add.test.mjs', "import { add } from '../src/add.mjs';\\nif (add(1, 2) !== 3) throw new Error('wrong sum');\\n");
await import('./run.mjs');\n`);
  git(remote, 'init', '--bare', '-q'); git(clone, 'init', '-q', '-b', 'main'); git(clone, 'add', '.');
  git(clone, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');

  const requests: Request[] = [];
  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (!raw) { res.writeHead(404).end(); return; } // Tirion may ask for a model list first.
    const input = JSON.parse(raw) as Request;
    requests.push(input);
    const all = JSON.stringify(input.messages);
    const answer = (value: object) => ({ delta: { role: 'assistant', content: JSON.stringify(value) }, finish: 'stop' });
    const called = input.messages.some(message => message.role === 'tool');
    const reply = all.includes('You are an independent reviewer') ? answer({ approved: true, reason: 'Correct', problems: [] }) :
      all.includes('Triage this GitHub issue') ? answer({ type: 'bug', areas: [], fixable: true, reason: 'It subtracts', duplicateOf: 0, evidence: [{ path: 'src/add.mjs', quote: 'add = (a, b) => a - b' }] }) :
      called ? answer({ rootCause: 'Wrong sign', change: 'Use plus' }) :
      { delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'shell', arguments: JSON.stringify({ command: 'node edit.mjs', description: 'Fix and test',
        workdir: null, yield_time_ms: null, run_in_background: null, sandbox_permissions: null, sandbox_write_paths: null, justification: null }) } }] }, finish: 'tool_calls' };
    const chunk = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'fixture/model', choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    res.setHeader('content-type', 'text/event-stream');
    res.end(chunk(reply.delta, null) + chunk({}, reply.finish) + 'data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => model.close());
  writeFileSync(join(root, 'tirion/config/user-settings.toml'), gatewayProfile('fixture/model').replace(':8765', `:${(model.address() as AddressInfo).port}`));
  process.env.TIRION_HOME = join(root, 'tirion');
  t.after(() => { delete process.env.TIRION_HOME; });

  const pulls: string[] = [], lines: string[] = [];
  const github: AutopilotGitHub = { issues: async () => [{ number: 1, title: 'add is wrong', body: 'add(1, 2) is -1', labels: [], authorId: 7 }],
    labels: async () => [], createLabel: async () => {}, addLabels: async () => {}, comment: async () => {}, updatePull: async () => {}, markReady: async () => {},
    openPull: async ({ branch }) => { pulls.push(branch); return { number: 5, url: 'https://example.test/5' }; },
    pullState: async () => ({ open: true, draft: true, head: git(remote, 'rev-parse', 'refs/heads/nightcrew/issue-1') }), sonarGate: async () => 'passed' };
  const gitDirectory = join(clone, '.git'), command = [process.execPath, 'run.mjs'];
  const [item] = await runAutopilot({ repo: 'me/fork', ownerId: 7, defaultBranch: 'main', clone, state: join(root, 'state'), commands: { install: [], test: command, suite: command },
    hours: 1, once: true, pollMs: 50, pushUrl: remote, token: 'github_pat_fixture', vortex: false, github, log: line => { lines.push(line); },
    tests: sandboxedTests(gitDirectory),
    tirion: signedInTirion(binary!, { gitDirectory, privateDirectory: hidden }) });
  assert.equal(item?.status, 'ready', `${lines.join('\n')}\n${JSON.stringify(item)}\n${JSON.stringify(requests.at(-1)?.messages.slice(-2) ?? 'no request').slice(-3000)}`);
  assert.deepEqual(pulls, ['nightcrew/issue-1']);
  assert.equal(git(remote, 'show', 'nightcrew/issue-1:src/add.mjs'), 'export const add = (a, b) => a + b;');
  assert.equal(JSON.stringify(requests).includes('fixture-private-value'), false);
});
