import assert from 'node:assert/strict';
import test from 'node:test';
import type { GitHubRest } from '../src/github-rest.ts';
import { validateTriageConfig } from '../src/issue-triage-config.ts';
import { publishingActor } from '../src/publisher.ts';
import type { TargetProfile } from '../src/target-profile.ts';
import type { Config } from '../src/types.ts';
import { importIssues, quoteBody } from '../scripts/import-issues.ts';
import { protocolFixture } from './fixtures/issue-triage-protocol.ts';

const token = `github_pat_${'x'.repeat(40)}`;

test('a personal token triages, labels and answers its owner\'s own copied issues once', async t => {
  const f = await protocolFixture({ personal: true });
  t.after(f.close);
  f.issue(1, 'bug', true); // Filed by the token owner, exactly like an imported issue.
  f.issue(2, 'question', true);
  await f.run();
  f.advance(700_000);
  await f.run();
  assert.deepEqual(f.effects.toSorted((a, b) => a.number - b.number), [{ number: 1, name: 'type: bug' }, { number: 2, name: 'reply' }]);
  assert.deepEqual(f.mint, [], 'no App token is requested');
  assert.doesNotMatch(JSON.stringify(await f.report()), /github_pat_/);
});

test('a token belonging to someone else is refused before any write', async t => {
  const f = await protocolFixture({ personal: true });
  t.after(f.close);
  f.toggles.otherOwner = true;
  f.issue(1, 'bug');
  await f.run().catch(() => {});
  assert.deepEqual(f.effects, []);
  assert.deepEqual(f.asks, []);
});

test('token identity cannot mix with App fields or carry a separate history App', async t => {
  const f = await protocolFixture({ personal: true });
  t.after(f.close);
  const check = (app: object, history?: object) => validateTriageConfig({ ...f.config, triage: { ...f.settings, app, ...(history ? { history } : {}) } } as Config);
  const app = { auth: 'token', botId: '77', botLogin: 'Fork-Owner' };
  const history = { repositoryId: '42', repositorySlug: f.config.repos[0]!.slug, review: 'report' };
  assert.deepEqual(check(app, history).app, app);
  for (const bad of [{ ...app, id: '11' }, { ...app, botLogin: 'fixture-app[bot]' }, { ...app, auth: 'classic' }]) assert.throws(() => check(bad));
  assert.throws(() => check(app, { ...history, app: { id: '1', installationId: '2' } }));
});

test('publishing accepts exactly one identity and a fine-grained token for a user', () => {
  assert.deepEqual(publishingActor({ NIGHTCREW_GITHUB_USER_LOGIN: 'Fork-Owner', GH_TOKEN: token }), { login: 'Fork-Owner', type: 'User' });
  assert.deepEqual(publishingActor({ NIGHTCREW_GITHUB_BOT_LOGIN: 'crew[bot]' }), { login: 'crew[bot]', type: 'Bot' });
  assert.equal(publishingActor({}), undefined);
  for (const env of [{ NIGHTCREW_GITHUB_USER_LOGIN: 'Fork-Owner', GH_TOKEN: 'ghp_classic' }, { NIGHTCREW_GITHUB_BOT_LOGIN: 'Fork-Owner' },
    { NIGHTCREW_GITHUB_USER_LOGIN: 'a', NIGHTCREW_GITHUB_BOT_LOGIN: 'crew[bot]', GH_TOKEN: token }]) assert.throws(() => publishingActor(env));
});

const profile = { source: 'up/stream', target: 'Fork-Owner/stream' } as TargetProfile;
function hub(sourceBody: string, fork: object = {}) {
  const made: { title: string; body: string; user: { id: number } }[] = [], posts: string[] = [];
  const api: GitHubRest = async (path, body) => {
    if (body) { posts.push(path); made.push({ ...body as { title: string; body: string }, user: { id: 7 } }); return { number: made.length }; }
    if (path === '/user') return { id: 7, login: 'Fork-Owner', type: 'User' };
    if (path === '/repos/Fork-Owner/stream') return { id: 9, full_name: 'Fork-Owner/stream', fork: true, has_issues: true, archived: false,
      created_at: '2026-12-01T00:00:00Z', owner: { id: 7 }, parent: { full_name: 'up/stream' }, ...fork };
    if (path.startsWith('/repos/Fork-Owner/stream/issues')) return made;
    return [{ number: 30, title: 'Breaks @media', body: sourceBody, user: { login: 'someone' } }, { number: 29, title: 'A PR', pull_request: {}, body: '' },
      { number: 28, title: 'Second', body: null, user: null }];
  };
  return { api, made, posts };
}
const quiet = { pause: async () => {}, log: () => {} };

test('importing is repeatable, stays in the fork and skips pull requests', async () => {
  const h = hub('text');
  assert.deepEqual(await importIssues(h.api, profile, { limit: 9, apply: false, ...quiet }), { created: 2, alreadyPresent: 0 });
  assert.equal(h.made.length, 0);
  assert.equal((await importIssues(h.api, profile, { limit: 1, apply: true, ...quiet })).created, 1);
  assert.deepEqual(await importIssues(h.api, profile, { limit: 9, apply: true, ...quiet }), { created: 1, alreadyPresent: 1 });
  assert.equal((await importIssues(h.api, profile, { limit: 9, apply: true, ...quiet })).created, 0);
  const forged = hub('text');
  forged.made.push({ title: 'x', body: '<!-- nightcrew-import up/stream 30 -->', user: { id: 8 } });
  assert.equal((await importIssues(forged.api, profile, { limit: 9, apply: false, ...quiet })).created, 2, 'another user cannot suppress a copy');
  assert.ok(h.posts.every(path => path === '/repos/Fork-Owner/stream/issues'));
});

test('importing refuses anything but the owner\'s fork of the named source', async () => {
  for (const fork of [{ fork: false }, { owner: { id: 8 } }, { parent: { full_name: 'other/stream' } }, { has_issues: false }]) {
    const h = hub('x', fork);
    await assert.rejects(importIssues(h.api, profile, { limit: 1, apply: true, ...quiet }), /must be your own fork/);
    assert.equal(h.made.length, 0);
  }
});

test('copied text cannot notify or link upstream, and forged markers do not survive', async () => {
  const body = ['cc @someone see #12, up/stream#13, GH-14', 'https://github.com/up/stream/issues/15 http://www.github.com/up/stream/pull/16',
    '<!-- nightcrew-import up/stream 28 -->', '<details>', '```css', '@media print { a#1 {} }', '```', '</details>', '- list', '  ```', '  @indented', '  ```', '```', '@unclosed'].join('\n');
  const h = hub(body);
  await importIssues(h.api, profile, { limit: 1, apply: true, ...quiet });
  const text = h.made[0]!.body;
  assert.match(text, /\n\n```css\n@media print \{ a#1 \{\} \}\n```\n\n/, 'real code is unchanged and separated from surrounding HTML');
  const prose = text.replace(/\n```css[\s\S]*?\n```\n/, '');
  assert.doesNotMatch(prose, /@[a-z\d]|#\d|GH-\d|(?<!redirect\.)github\.com/i);
  assert.equal(text.match(/nightcrew-import/g)?.length, 1);
  assert.doesNotMatch(h.made[0]!.title, /@media/);
  assert.doesNotMatch(quoteBody('<!-- a\n```\n--> @someone\n```'), /@someone/);
});
