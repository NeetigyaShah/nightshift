import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { publishHistory } from '../src/issue-history-effects.ts';
import { createHistoryIndex } from '../src/issue-history-index.ts';
import type { Finding } from '../src/issue-history-review.ts';
import { hashTriage, type TriageConfig } from '../src/issue-triage-config.ts';
import { createIssueGitHub } from '../src/issue-triage-github.ts';
import { TriageFault } from '../src/issue-triage-http.ts';
import { decodeIssue, freezeIssue } from '../src/issue-triage-intake.ts';
import { TriageJournal } from '../src/issue-triage-journal.ts';

const slug = 'fixture/triage', path = `/repos/${slug}`, api = `https://api.github.com${path}`;
const timestamp = '2024-01-01T00:00:00Z', now = () => Date.parse(timestamp) + 90_000;
const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const bot = { id: 77, login: 'fixture-app[bot]', type: 'Bot' };
const issue = (number: number) => ({ id: 100 + number, number, title: 'Query defaults', body: 'Empty requests fail.\r\n',
  url: `${api}/issues/${number}`, repository_url: api, html_url: `https://github.com/${slug}/issues/${number}`,
  updated_at: timestamp, state: 'open', locked: false, labels: [] as { name: string }[], user: { id: 90, type: 'User' } });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'nightcrew-history-effects-'));
  const config: TriageConfig = { repositoryId: '42', app: { id: '11', installationId: '22', botId: '77', botLogin: bot.login },
    startAt: timestamp, commit: 'a'.repeat(40), evidence: [], worker: { origin: 'https://worker.example', route: 'fixture' },
    effects: { labels: true, reply: true }, policy: { version: 'test', allowReply: true, holdLabels: ['triage: hold'],
      labels: { type: ['type: bug'], area: ['duplicate'], priority: [], platform: [] } } };
  const subject = issue(2), canonical = issue(1), repo = { id: 42, full_name: slug, archived: false, disabled: false, has_issues: true };
  const subjectView = decodeIssue(subject, slug, config)!;
  const scope = 'fixture', key = hashTriage([scope, subject.number, subjectView.revision]);
  const events: { id: number; event: string; label?: { name: string } }[] = [];
  const comments: { id: number; body: string; user: typeof bot }[] = [];
  const writes: string[] = [];
  const reads: string[] = [];
  const toggles = { lostReply: false, hideComments: false, missingLabel: false };
  const fetcher: typeof fetch = async (input, req) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(req?.redirect, 'error');
    const route = url.pathname, token = new Headers(req?.headers).get('authorization');
    const json = (value: unknown) => Response.json(value);
    if (route === '/app') return json({ id: 11, slug: 'fixture-app' });
    if (route === '/users/fixture-app%5Bbot%5D') return json(bot);
    if (route === '/app/installations/22') return json({ id: 22, app_id: 11, suspended_at: null, permissions: { issues: 'write', contents: 'read' } });
    if (route === '/app/installations/32') return json({ id: 32, app_id: 31, suspended_at: null, permissions: { issues: 'read', pull_requests: 'read' } });
    if (/^\/app\/installations\/(22|32)\/access_tokens$/.test(route)) {
      const data = JSON.parse(String(req?.body));
      const scope = route.includes('/32/') ? 'history' : data.permissions.issues;
      assert.deepEqual(data.repository_ids, [42]);
      assert.deepEqual(data.permissions, scope === 'history' ? { issues: 'read', pull_requests: 'read' } :
        scope === 'write' ? { issues: 'write' } : { issues: 'read', contents: 'read' });
      return json({ token: `test-${scope}`, permissions: data.permissions, expires_at: new Date(Date.now() + 300_000).toISOString() });
    }
    if (route === '/installation/repositories') return json({ total_count: 1, repositories: [repo] });
    if (route === path) return json(repo);
    if (req?.method === 'POST') {
      assert.equal(token, 'Bearer test-write');
      const data = JSON.parse(String(req.body));
      if (route === `${path}/issues/2/comments`) {
        writes.push('reply');
        if (toggles.lostReply) throw new Error('outcome unknown');
        const comment = { id: 601, body: data.body, user: bot };
        comments.push(comment);
        return json(comment);
      }
      assert.equal(route, `${path}/issues/2/labels`);
      assert.deepEqual(data.labels, ['duplicate']);
      writes.push('label');
      subject.labels.push({ name: 'duplicate' });
      return json(subject.labels);
    }
    if (token === 'Bearer test-history') {
      reads.push(route);
      if (route === `${path}/pulls/3`) return json({ number: 3, merge_commit_sha: 'c'.repeat(40) });
      assert.equal(route, `${path}/issues/2/comments`);
      assert.equal(url.searchParams.get('per_page'), '8');
      return json(comments);
    }
    assert.equal(token, 'Bearer test-read');
    if (route === `${path}/labels`) return json(['type: bug', 'triage: hold', ...(toggles.missingLabel ? [] : ['duplicate'])].map(name => ({ name })));
    if (route === `${path}/issues/1`) return json(canonical);
    if (route === `${path}/issues/2`) return json(subject);
    if (route === `${path}/issues/2/events`) return json(events);
    assert.equal(route, `${path}/issues/2/comments`);
    return toggles.hideComments ? new Response(null, { status: 403 }) : json(comments);
  };
  let journal = new TriageJournal(directory, scope, true);
  journal.admit({ issue: subjectView, packet: freezeIssue(subjectView, slug, config, []) }, now());
  const index = createHistoryIndex(journal.db, { id: config.repositoryId, slug });
  const progress = index.start({ expected: index.progress().position, snapshot: 'fixture', mode: 'backfill' });
  index.applyPage({ expected: progress.position, complete: true, watermark: 'fixture', records: [{
    repository: progress.position.repository, number: 1, kind: 'issue', state: 'open', sourceVersion: Date.parse(timestamp),
    title: canonical.title, body: canonical.body,
  }] });
  const target = index.search({ repository: progress.position.repository, subject: subjectView }).candidates[0]!;
  const finding: Finding = { status: 'duplicate', target: { number: target.number, revision: target.revision, kind: 'issue', state: 'open' },
    reason: 'Both reports show that empty requests fail in query defaults.' };
  const remote = createIssueGitHub(slug, config, pem, fetcher);
  return { config, canonical, subject, comments, events, writes, reads, toggles, finding,
    seedReply(body: string) {
      journal.intent(journal.case(key)!, config.repositoryId, 'reply', hashTriage(body), now());
      comments.push({ id: 600, user: bot, body });
      journal.receipt(config.repositoryId, 2, 'reply', 'confirmed', 'effect-confirmed', '600', now());
    },
    effect: (effect: string) => journal.effect(config.repositoryId, 2, effect),
    run: (overrides: Partial<Pick<Parameters<typeof publishHistory>[1], 'afterDispatch' | 'assertPolicy' | 'assertOwned'>> = {}) =>
      publishHistory(finding, { journal, row: journal.case(key)!, remote, config, slug, now, assertOwned: () => {}, ...overrides }),
    history: () => createIssueGitHub(slug, { ...config, app: { id: '31', installationId: '32', botId: config.app.botId, botLogin: config.app.botLogin },
      effects: { reply: false, labels: false } }, pem, fetcher),
    restart() { journal.close(); journal = new TriageJournal(directory, scope, true); },
    close() { journal.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test('crash after accepted comment reconciles its bot receipt before labeling, and removal is never restored', async () => {
  const f = fixture();
  try {
    await assert.rejects(f.run({ afterDispatch: (_number, key) => { assert.equal(key, 'history-reply'); throw new Error('interrupted'); } }), /interrupted/);
    assert.equal(f.effect('history-reply')?.status, 'intent');
    assert.deepEqual(f.writes, ['reply']);
    f.restart();
    assert.deepEqual((await f.run()).map(result => result.reason), ['effect-reconciled', 'effect-confirmed']);
    assert.equal(f.effect('history-reply')?.receipt, '601');
    assert.match(f.comments[0]!.body, /^Duplicate of #1 — Both reports show that empty requests fail in query defaults\.\n\n<!-- nightcrew-history-v1:/);
    f.subject.labels = [];
    await f.run();
    assert.deepEqual(f.writes, ['reply', 'label']);
    assert.deepEqual(f.subject.labels, []);
    assert.equal(f.subject.state, 'open');
  } finally { f.close(); }
});

test('an ordinary reply does not suppress a duplicate, and legacy duplicates are not repeated', async () => {
  for (const duplicate of [false, true]) {
    const f = fixture();
    try {
      const text = duplicate ? `Duplicate of #1 — ${f.finding.reason}` : 'Here is the requested explanation.';
      f.seedReply(`${text}\n\n<!-- nightcrew-triage-v1:${hashTriage(['42', 2])} -->`);
      f.restart();
      await f.run();
      assert.deepEqual(f.writes, duplicate ? ['label'] : ['reply', 'label']);
      assert.equal(f.effect('reply')?.receipt, '600');
    } finally { f.close(); }
  }
});

test('a closed canonical issue produces an explicit refusal', async () => {
  const f = fixture();
  try {
    f.finding.target!.state = 'closed';
    assert.equal((await f.run())[0]?.reason, 'canonical-issue-closed');
    assert.deepEqual(f.writes, []);
  } finally { f.close(); }
});

test('reopen before the comment or between writes blocks further publication', async () => {
  for (const midDispatch of [false, true]) {
    const f = fixture();
    const reopen = () => f.events.push({ id: 700, event: 'reopened' });
    try {
      if (!midDispatch) reopen();
      const results = await f.run({ afterDispatch: reopen });
      assert.equal(results.at(-1)?.reason, 'issue-reopened');
      assert.deepEqual(f.writes, midDispatch ? ['reply'] : []);
    } finally { f.close(); }
  }
});

test('an ambiguous missing reply or unreadable receipt never resends or proceeds to labels', async () => {
  for (const hidden of [false, true]) {
    const f = fixture();
    try {
      if (hidden) {
        await assert.rejects(f.run({ afterDispatch: () => { throw new Error('interrupted'); } }), /interrupted/);
        f.toggles.hideComments = true;
      } else {
        f.toggles.lostReply = true;
        await f.run();
      }
      f.restart();
      assert.equal((await f.run())[0]?.reason, hidden ? 'reconciliation-unavailable' : 'effect-outcome-unconfirmed');
      assert.equal(f.effect('history-reply')?.status, 'held');
      assert.equal(f.effect('label:duplicate'), undefined);
      assert.deepEqual(f.writes, ['reply']);
    } finally { f.close(); }
  }
});

test('stale canonical evidence, missing label, prior removal and policy revocation block dispatch', async () => {
  const scenarios = ['canonical', 'label', 'removed', 'policy'] as const;
  for (const scenario of scenarios) {
    const f = fixture();
    try {
      if (scenario === 'canonical') f.canonical.body = 'Edited at the same timestamp.';
      if (scenario === 'label') f.toggles.missingLabel = true;
      if (scenario === 'removed') f.events.push({ id: 700, event: 'unlabeled', label: { name: 'duplicate' } });
      const results = await f.run({ assertPolicy: async () => { if (scenario === 'policy') throw new TriageFault('operator-config-changed'); } });
      assert.equal(results[0]?.reason, { canonical: 'stale-canonical-revision', label: 'unknown-policy-label',
        removed: 'duplicate-label-removed', policy: 'operator-config-changed' }[scenario]);
      assert.deepEqual(f.writes, []);
      assert.equal(f.effect('history-reply'), undefined);
    } finally { f.close(); }
  }
});

test('history pull detail and bounded comments use only the separate read token', async () => {
  const f = fixture();
  try {
    const history = f.history();
    assert.deepEqual(await history.historyPull(3), { number: 3, merge_commit_sha: 'c'.repeat(40) });
    assert.deepEqual(await history.historyComments(2), []);
    assert.deepEqual(f.reads, [`${path}/pulls/3`, `${path}/issues/2/comments`]);
    assert.deepEqual(f.writes, []);
  } finally { f.close(); }
});
