// Called by setup-linux.sh. Reads credentials from the environment and writes owner-only files; prints no secret.
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { githubRest } from '../src/github-rest.ts';
import { groups, record, validateTriageConfig } from '../src/issue-triage-config.ts';
import { checkLabelPolicy, readPinnedExcerpts } from '../src/issue-triage-intake.ts';
import { createIssueGitHub } from '../src/issue-triage-github.ts';
import { ownedFork, readProfile } from '../src/target-profile.ts';
import type { Config } from '../src/types.ts';

const { values } = parseArgs({ options: { target: { type: 'string', default: 'prettier' }, image: { type: 'string' },
  'model-url': { type: 'string' }, model: { type: 'string' }, 'worker-only': { type: 'boolean', default: false } } });
const home = join(homedir(), '.config', 'nightcrew');
const { image, model } = values, url = values['model-url'];
if (!image || !model || !url) throw new Error('Missing setup value');
const secret = (value: string | undefined, name: string) => {
  // systemd EnvironmentFile parsing: refuse anything that would need quoting.
  if (value && !/^[\w.~+/=:-]{1,4096}$/.test(value)) throw new Error(`${name} contains unsupported characters`);
  return value ?? '';
};
const route = 'gateway-v1', origin = 'https://localhost:8443';
const previous = await readFile(join(home, 'worker.env'), 'utf8').catch(() => '');
const workerToken = /^NIGHTCREW_TRIAGE_WORKER_TOKEN=(.+)$/m.exec(previous)?.[1] ?? randomBytes(32).toString('base64url');
const env = (entries: Record<string, string>) => Object.entries(entries).map(([key, value]) => `${key}=${value}\n`).join('');
const save = (name: string, text: string) => writeFile(join(home, name), text, { mode: 0o600 });
await mkdir(home, { recursive: true, mode: 0o700 });
await save('worker.env', env({ TRIAGE_BIND_HOST: '127.0.0.1', TRIAGE_PORT: '8443', TRIAGE_TLS_CERT: join(home, 'tls.crt'), TRIAGE_TLS_KEY: join(home, 'tls.key'),
  TRIAGE_ROUTE: route, TRIAGE_IMAGE_ID: image, TRIAGE_GATEWAY_URL: url, TRIAGE_GATEWAY_MODEL: model,
  TRIAGE_GATEWAY_TOKEN: secret(process.env.NIGHTCREW_MODEL_API_KEY, 'Model key'), NIGHTCREW_TRIAGE_WORKER_TOKEN: workerToken }));
const shared = { NIGHTCREW_TRIAGE_WORKER_TOKEN: workerToken, NODE_EXTRA_CA_CERTS: join(home, 'tls.crt') };
if (values['worker-only']) await save('control.env', env(shared));
else {
  const token = process.env.GH_TOKEN, api = githubRest(token), profile = await readProfile(values.target);
  const fork = await ownedFork(api, profile);
  const existing = new Set<string>();
  for (let page = 1; page <= 20; page++) {
    const rows = await api(`/repos/${profile.target}/labels?per_page=100&page=${page}`);
    if (!Array.isArray(rows)) throw new Error('Unexpected label list');
    for (const row of rows) existing.add(String(record(row)?.name).toLowerCase());
    if (rows.length < 100) break;
  }
  for (const name of [...groups.flatMap(group => profile.policy.labels[group]), ...profile.policy.holdLabels]) {
    if (!existing.has(name.toLowerCase())) await api(`/repos/${profile.target}/labels`, { name, color: 'c5def5', description: 'Used by NightCrew' });
  }
  const checkout = join(home, 'empty-checkout');
  await mkdir(checkout, { recursive: true, mode: 0o700 });
  const file = join(home, 'config.json');
  const old = record(JSON.parse(await readFile(file, 'utf8').catch(() => 'null'))), oldTriage = record(old?.triage);
  const kept = oldTriage?.repositoryId === fork.repositoryId ? oldTriage : undefined;
  const config = { stateDir: 'private-triage', repos: [{ slug: profile.target, path: checkout, enabled: ['issue'] }], publish: false, intervalMs: 60_000, concurrency: 2,
    triage: { repositoryId: fork.repositoryId, app: { auth: 'token', botId: fork.userId, botLogin: fork.login },
      startAt: fork.createdAt, commit: profile.commit, evidence: profile.evidence, policy: profile.policy,
      worker: { origin, route }, effects: kept?.effects ?? { labels: false, reply: false } } };
  const triage = validateTriageConfig(config as Config);
  // Read-only proof of identity, labels and pinned evidence before anything starts.
  const remote = createIssueGitHub(profile.target, triage, token);
  await remote.preflight();
  await checkLabelPolicy(remote, triage);
  await readPinnedExcerpts(remote, triage);
  await save('config.json', `${JSON.stringify(config, null, 2)}\n`);
  await save('control.env', env({ ...shared, GH_TOKEN: secret(token, 'GitHub token'), NIGHTCREW_GITHUB_USER_LOGIN: fork.login }));
  console.log('GitHub ready: token, fork, labels and pinned evidence verified');
}
console.log('Private settings saved in ~/.config/nightcrew');
