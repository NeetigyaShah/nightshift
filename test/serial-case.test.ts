import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { admission, runSerialCase, serialScope } from '../src/serial-case.ts';
import { hashTriage, triageScope } from '../src/issue-triage-config.ts';
import { TriageJournal, historyBinding } from '../src/issue-triage-journal.ts';
import { decodeIssue, freezeIssue } from '../src/issue-triage-intake.ts';
import { reviewSonarCase, saveSonarCaseLink } from '../src/sonar-case-admission.ts';
import { defaultServices } from '../src/crew.ts';
import { issueSignal } from '../src/discovery.ts';
import { main } from '../src/cli.ts';
import { writeFile } from 'node:fs/promises';
import { mkdir } from 'node:fs/promises';
import { linkedRemediation } from '../src/linked-remediation.ts';
import { redact } from '../src/store.ts';
import type { Config } from '../src/types.ts';
import { base, digest, finding, ref, rule, path } from './sonar-evidence-fixture.ts';

test('serial tick waits for canonical history and linked evidence, resumes once and never auto-publishes', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'serial-case-')));
  let journal: TriageJournal | undefined;
  t.after(async () => { journal?.close(); await rm(root, { recursive: true, force: true }); });
  const slug = 'owner/project', stateDir = join(root, 'state');
  const repo = { slug, path: join(root, 'repo'), sonarProject: 'project' };
  await mkdir(repo.path);
  const common = { stateDir, repos: [repo], publish: false };
  const triage: Config = { ...common, triage: { repositoryId: '1', startAt: '2025-01-01T00:00:00Z', commit: base,
    app: { id: '2', installationId: '3', botId: '4', botLogin: 'crew[bot]' }, effects: { labels: false, reply: false },
    evidence: [{ path, startLine: 1, endLine: 2 }], worker: { origin: 'https://worker.example', route: 'route' },
    policy: { version: 'v1', allowReply: false, labels: { type: ['bug'], area: [], priority: [], platform: [] }, holdLabels: ['hold'] },
    history: { repositoryId: '1', repositorySlug: slug, app: { id: '5', installationId: '6' }, review: 'report' } } };
  const pilot = { ...common, pilot: { repo: slug, issue: 7 } };
  const sonar = { ...common, sonarUrl: 'https://sonar.example', sonarIntake: { branch: 'main', baselineSha: base, rule, path } };
  const plans = { triage, pilot, sonar };
  const { settings, scanner, id } = serialScope(plans);
  assert.throws(() => serialScope({ ...plans, sonar: { ...sonar, stateDir: root } }));
  const raw = { number: 7, title: 'Counter', body: 'One too few', html_url: `https://github.com/${slug}/issues/7`,
    updated_at: '2026-01-01T00:00:00Z', id: 11, user: { id: 12, type: 'User' }, state: 'open', labels: [], locked: false };
  const issue = decodeIssue(raw, slug, settings)!;
  const packet = freezeIssue(issue, slug, settings, [{ id: 'one', path, startLine: 1, text: 'count' }])!;
  journal = new TriageJournal(stateDir, triageScope(triage, settings), true);
  const store = journal.store;
  const events: string[] = [];
  let link = false;
  const tick = () => runSerialCase(plans, async () => {}, {
    issue: async () => raw,
    tick: async config => {
      events.push(config === triage ? 'triage' : 'sonar');
      if (config === triage || !link) return;
      const selected = finding();
      const reviewed = await reviewSonarCase(store, { repository: slug, base, instance: scanner.identity.instance, project: 'project',
        sourceRef: selected.ref, finding: { id: selected.key, version: selected.version, analysis: 'analysis-base', state: 'open', order: 1 } }, {
        readCase: async () => ({ repository: slug, base, canonicalCase: id, issueNumber: 7, caseSignalId: store.signal(id).id,
          generation: 0, issueSourceRef: ref('2'), issue: { id: 'issue-7', order: 1, open: true, version: digest('d') } }),
        reviewSameCause: async (snapshot, sources) => ({ snapshot, ...sources, verdict: 'same-cause', causeRef: ref('3') }),
      }, async () => {});
      assert.ok('receipt' in reviewed);
      store.saveSonarIntake(scanner.key, undefined, null, {});
      saveSonarCaseLink(store, scanner.key, store.sonarIntake(scanner.key)!.generation, '{}', reviewed, (caseLink, caseLinkRefusal) => ({
        identity: { ...scanner.identity, analysisId: 'analysis-base', rule, path }, caseLink, caseLinkRefusal, coverage: { confirmed: true }, selected,
      }));
    },
    services: { ...defaultServices, preflightPilot: async () => ({ base, binding: digest('d'), id: 'count', expected: '1' }),
      history: async () => ({ related: [], priorFixes: [], merges: [] }),
      assess: async (_c, _r, signal) => {
        events.push('assess');
        assert.ok(signal.data?.caseHistory);
        assert.equal(signal.data?.sonarFinding && (signal.data.sonarFinding as { key: string }).key, finding().key);
        return { disposition: 'report-only', allowedPaths: [], reason: 'No reproduction', evidence: ['reviewed'] };
      }, repair: async () => assert.fail('No reproduction'), publish: async () => assert.fail('No write authority') },
  });
  assert.equal((await tick()).status, 'held');
  journal.admit({ issue, packet }, 1);
  const row = journal.case(hashTriage([journal.scope, 7, issue.revision]))!;
  journal.save(row, 'reviewed', { status: 'recommended', binding: { packetSha256: hashTriage(packet) }, classification: { value: 'bug' }, confidence: { level: 'supported' } });
  journal.settle(row, 2, 'reviewed');
  journal.db.exec('CREATE TABLE issue_history_admission_v1(repo_id TEXT,scope TEXT,case_id TEXT,revision TEXT,canonical TEXT)');
  journal.db.prepare('INSERT INTO issue_history_admission_v1 VALUES(?,?,?,?,?)').run('1', journal.scope, row.id, issue.revision, 'other');
  const binding = historyBinding(settings.history!);
  journal.saveHistory('1', binding, { status: 'complete', reason: 'ready', due: 1, completed: 1, failures: 0, reconciles: 1, pages: 1, staged: 1, indexed: 1, clipped: 0 });
  journal.saveCaseHistory(row, binding, 1, { outcome: 'no-matches', candidates: [], truncated: false, queryClipped: false, queryTermsLimited: false });
  assert.equal(admission(journal, settings, issue), undefined);
  journal.db.exec('UPDATE issue_history_admission_v1 SET canonical=case_id');
  assert.equal(admission(journal, settings, { ...issue, labels: ['hold'] }), undefined);
  assert.equal((await tick()).status, 'held');
  assert.throws(() => linkedRemediation(store, sonar, pilot.pilot, base));
  link = true;
  assert.equal((await tick()).status, 'no-repair');
  assert.equal((await tick()).status, 'no-repair');
  assert.equal(linkedRemediation(store, sonar, pilot.pilot, base)?.pin.finding.id, finding().key);
  assert.deepEqual(events, ['triage', 'triage', 'sonar', 'triage', 'sonar', 'assess', 'triage', 'sonar']);
  const file = join(root, 'pilot.json');
  await writeFile(file, JSON.stringify(pilot));
  let line = '';
  await main(['case-history', '--config', file], { triagePorts: { fixtureState: true }, print: text => { line = text; } });
  assert.equal(JSON.parse(line).history.triage.classification, 'bug');
  assert.doesNotMatch(line, /One too few/);
  raw.body = 'changed';
  assert.equal((await tick()).status, 'held');
});

test('case commands refuse CLI-supplied configuration paths before opening a file', async () => {
  for (const action of ['case-run', 'case-shift']) {
    await assert.rejects(main([action, '--triage-config', '../private.json', '--pilot-config', 'pilot.json',
      '--sonar-config', 'sonar.json']), /no path arguments/);
  }
});
 
test('token-only URL credentials are removed before issue storage and log output', () => {
  const url = 'https://opaque-example@host.test/path';
  const signal = issueSignal({ slug: 'demo/repo', path: '.' }, { number: 7, title: url, body: url });
  assert.doesNotMatch(JSON.stringify(signal), /opaque-example/);
  assert.doesNotMatch(redact({ url }), /opaque-example/);
});
