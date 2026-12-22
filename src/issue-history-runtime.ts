import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { hashTriage, type TriageConfig, type TriageHistoryConfig } from './issue-triage-config.ts';
import { historyBinding, type Case, type CaseHistory, type HistoryState, type TriageJournal } from './issue-triage-journal.ts';
import { createHistoryIndex, HistoryIndexError, type HistoryIndexProgress } from './issue-history-index.ts';
import { createHistorySource, HistorySourceError } from './issue-history-source.ts';
import { step } from './workflow-log.ts';

const budgetMs = 8_000;
const refreshMs = 5 * 60_000;
const maxReconciles = 3;
const maxQueries = 4;
const held = Number.MAX_SAFE_INTEGER;
const initial: HistoryState = { status: 'not-ready', reason: 'not-started', due: 0, failures: 0, reconciles: 0,
  completed: 0, pages: 0, staged: 0, indexed: 0, clipped: 0 };

type Fence = { key: string; owner: string; assert: () => void };
type Options = { journal: TriageJournal; triage: TriageConfig; config: TriageHistoryConfig; fence: Fence;
  env: NodeJS.ProcessEnv; now: () => number; fetcher?: typeof fetch; assertPolicy?: () => Promise<void> };
type Index = ReturnType<typeof createHistoryIndex>;
type Source = ReturnType<typeof createHistorySource>;

// These TEMP triggers are connection-local. The source/index contracts commit their data and their progress together,
// so checking progress writes inside SQLite also fences commits after an async fetch without changing either module.
function guard(db: DatabaseSync, targets: readonly string[], operations: readonly ('INSERT' | 'UPDATE' | 'DELETE')[]) {
  for (const name of targets) for (const op of operations) db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS history_guard_${name}_${op}
    BEFORE ${op} ON main.${name} BEGIN
      SELECT RAISE(ABORT,'history-fence-lost') WHERE NOT EXISTS (
        SELECT 1 FROM main.ownership o JOIN temp.history_runner_fence f ON o.key=f.lease_key AND o.case_id=f.owner
        WHERE o.expires > unixepoch('subsec') * 1000
      );
    END;`);
}

const noResult = (): CaseHistory => ({ outcome: 'unavailable', candidates: [], truncated: false, queryClipped: false, queryTermsLimited: false });
function find(index: Index, journal: TriageJournal, row: Case, config: TriageHistoryConfig, generation: number): CaseHistory {
  try {
    const packet = journal.packet(row), review = journal.reviewed(row)?.binding;
    if (!packet || !review || packet.repository.id !== config.repositoryId || packet.repository.slug !== config.repositorySlug ||
        review.repository.id !== config.repositoryId || review.repository.slug !== config.repositorySlug ||
        packet.issue.number !== row.number || review.issue !== row.number || packet.issue.url !== row.url || review.url !== row.url ||
        packet.issue.revision !== row.revision || review.revision !== row.revision || packet.commit !== review.commit ||
        hashTriage(packet) !== review.packetSha256) return noResult();
    const result = index.search({ repository: packet.repository, subject: packet.issue });
    if (result.progress.position.generation !== generation ||
        (result.progress.status !== 'ready' && result.progress.status !== 'ready-empty')) return noResult();
    const candidates = result.candidates.map(({ number, kind, state, revision, clipped }) =>
      ({ number, kind, state, revision, clipped }));
    const limited = result.truncated || result.queryClipped || result.queryTermsLimited || result.searchableClipped > 0;
    return { candidates, outcome: candidates.length ? 'candidates' : limited ? 'inconclusive' : 'no-matches',
      truncated: result.truncated, queryClipped: result.queryClipped, queryTermsLimited: result.queryTermsLimited };
  } catch { return noResult(); }
}

export function createHistoryRuntime({ journal, triage, config, fence, env, now, fetcher = fetch, assertPolicy }: Options) {
  const binding = historyBinding(config), db = journal.db;
  const repository = { id: config.repositoryId, slug: config.repositorySlug };
  let index: Index | undefined, source: Source | undefined, guarded = false, signal: AbortSignal | undefined;
  let busy = false;
  const fetchWithinSlice: typeof fetch = async (input, init) => {
    fence.assert();
    const tickSignal = signal;
    if (!tickSignal) throw new Error('history-deadline');
    const requestSignal = init?.signal ? AbortSignal.any([tickSignal, init.signal]) : tickSignal;
    requestSignal.throwIfAborted();
    await assertPolicy?.();
    requestSignal.throwIfAborted();
    fence.assert();
    const response = await fetcher(input, { ...init, signal: requestSignal });
    requestSignal.throwIfAborted();
    fence.assert();
    return response;
  };

  async function tick() {
    if (busy) return;
    busy = true;
    const deadline = performance.now() + budgetMs;
    signal = AbortSignal.timeout(budgetMs);
    let state = { ...initial };
    let p: HistoryIndexProgress | undefined;
    const save = (change: Partial<HistoryState> = {}) => {
      fence.assert();
      state = { ...state, ...change };
      journal.saveHistory(repository.id, binding, state);
    };
    const observed = (progress: HistoryIndexProgress) => ({ pages: progress.position.page,
      indexed: progress.coverage.indexed, clipped: progress.coverage.clipped });
    const query = (reader: Index) => {
      if (performance.now() >= deadline) return;
      for (const row of journal.historyPending(binding, state.completed, maxQueries)) {
        if (performance.now() >= deadline) break;
        fence.assert();
        step('history-lookup', 'started', row.number);
        const found = find(reader, journal, row, config, state.completed);
        journal.saveCaseHistory(row, binding, state.completed, found);
        step('history-lookup', found.outcome === 'unavailable' ? 'blocked' : 'completed', row.number);
      }
    };
    const complete = (progress: HistoryIndexProgress, reader: Index) => {
      save({ ...observed(progress), status: 'complete', reason: 'traversal-committed', completed: progress.position.generation,
        due: now() + refreshMs, failures: 0, reconciles: 0 });
      step('history-index', 'completed');
      query(reader);
    };
    try {
      fence.assert();
      if (!guarded) {
        db.exec('CREATE TEMP TABLE IF NOT EXISTS history_runner_fence (lease_key TEXT NOT NULL, owner TEXT NOT NULL); DELETE FROM history_runner_fence;');
        db.prepare('INSERT INTO history_runner_fence VALUES (?,?)').run(fence.key, fence.owner);
        guard(db, ['issue_history_runtime_v1_state', 'issue_history_runtime_v1_case'], ['INSERT', 'UPDATE']);
        guarded = true;
      }
      const previous = journal.historyState(repository.id);
      if (previous && previous.binding !== binding) return; // Do not rebind an existing mirror to another App silently.
      state = previous?.state ?? state;
      if (state.due === held) return;
      const pem = env.NIGHTCREW_HISTORY_APP_KEY;
      if (!pem || pem.trim() === env.NIGHTCREW_TRIAGE_APP_KEY?.trim()) {
        step('history-index', 'blocked');
        if (state.reason !== 'history-app-unavailable') save({ status: 'not-ready', reason: 'history-app-unavailable', due: 0 });
        return;
      }
      await assertPolicy?.(); // Includes revocation/config changes while the CLI stays up.
      fence.assert();
      if (performance.now() >= deadline) return;
      if (!source) {
        try {
          source = createHistorySource({ db, slug: config.repositorySlug,
            settings: { ...triage, app: { ...triage.app, ...config.app }, effects: { labels: false, reply: false } },
            pem, fetcher: fetchWithinSlice, now });
        } catch (error) {
          if (!(error instanceof HistorySourceError) || error.code !== 'invalid-source') throw error;
          step('history-index', 'blocked');
          save({ status: 'not-ready', reason: 'history-app-unavailable', due: 0 });
          return;
        }
      }
      if (!index) {
        const reader = createHistoryIndex(db, repository, { approvedSynonyms: ['timeout'] });
        guard(db, ['issue_history_source_v1_state', 'issue_history_v1_progress'], ['INSERT', 'UPDATE']);
        guard(db, ['issue_history_source_v1_rows', 'issue_history_source_v1_seen', 'issue_history_source_v1_receipts'], ['DELETE']);
        index = reader;
      }
      p = index.progress();
      if (!previous && p.status !== 'unstarted') {
        step('history-index', 'blocked');
        save({ status: 'not-ready', reason: 'history-generation-mismatch', due: held });
        return;
      }
      const sourceProgress = source.progress();
      const aligned = !!sourceProgress && sourceProgress.position.generation === p.position.generation &&
        sourceProgress.position.snapshot === p.position.snapshot;
      const ready = p.status === 'ready' || p.status === 'ready-empty';
      if (ready && (!aligned || sourceProgress?.position.phase !== 'delivery' || !p.watermark)) {
        step('history-index', 'blocked');
        save({ ...observed(p), status: 'not-ready', reason: 'history-generation-mismatch', due: held });
        return;
      }
      // A crash after terminal applyPage, but before the journal update, is recovered from the index receipt.
      if (ready && aligned && state.completed < p.position.generation) {
        step('history-index', 'resumed');
        complete(p, index);
        return;
      }
      if (state.due > now()) {
        if (ready && state.status === 'complete' && state.completed === p.position.generation) query(index);
        return;
      }
      if (p.status === 'unstarted') {
        step('history-index', 'started');
        save({ status: 'partial', reason: 'backfill-starting' });
        p = index.start({ expected: p.position, snapshot: randomUUID(), mode: 'backfill' });
      } else if (ready && p.watermark) {
        step('history-index', 'started');
        save({ status: 'partial', reason: 'refresh-starting' });
        p = index.start({ expected: p.position, snapshot: randomUUID(), mode: 'refresh', fromWatermark: p.watermark });
      } else if (aligned && sourceProgress?.position.phase === 'shifted') {
        if (state.reconciles >= maxReconciles) {
          step('history-index', 'blocked');
          save({ status: 'partial', reason: 'history-reconcile-limit', due: held });
          return;
        }
        step('history-index', 'started');
        save({ status: 'partial', reason: 'reconcile-starting', reconciles: state.reconciles + 1 });
        p = index.start({ expected: p.position, snapshot: randomUUID(), mode: 'reconcile' });
      } else step('history-index', 'resumed');
      const existing = source.progress();
      const stage = existing && existing.position.generation === p.position.generation && existing.position.snapshot === p.position.snapshot
        ? existing : source.begin(p);
      save({ ...observed(p), status: 'partial', reason: 'traversal-in-progress', staged: stage.staged });
      if (performance.now() >= deadline) { step('history-index', 'waiting'); return; }
      fence.assert();
      if (stage.position.phase === 'delivery') {
        const page = source.indexPage(p);
        fence.assert();
        p = index.applyPage(page);
        if (page.complete && (p.status === 'ready' || p.status === 'ready-empty')) complete(p, index);
        else { save(observed(p)); step('history-index', 'waiting'); }
      } else {
        const next = await source.advance(stage.position);
        fence.assert();
        save({ staged: next.staged, failures: 0 });
        step('history-index', 'waiting');
      }
      if (performance.now() < deadline) source.prune();
    } catch (error) {
      const code = error instanceof HistorySourceError || error instanceof HistoryIndexError ? error.code : undefined;
      const reasons: Partial<Record<NonNullable<typeof code>, string>> = {
        'unstable-pages': 'history-shifted', 'remote-refused': 'history-app-or-source-refused', 'remote-backoff': 'history-source-backoff',
        'invalid-page': 'history-page-refused', 'snapshot-conflict': 'history-version-conflict', 'stale-generation': 'history-generation-mismatch',
        'stale-position': 'history-generation-mismatch',
      };
      step('history-index', code === 'remote-backoff' ? 'waiting' : code && code !== 'invalid-page' ? 'blocked' : 'failed');
      const failures = Math.min(6, state.failures + 1);
      const retry = Math.max(error instanceof HistorySourceError ? error.retryAfterMs ?? 0 : 0, Math.min(300_000, 5_000 * 2 ** failures));
      try {
        // If the lease or store failed, do not write an unfenced failure or fail Issue #1 work.
        save({ status: p?.status === 'partial' || p?.status === 'unstarted' && state.status === 'partial' ? 'partial' : 'not-ready',
          reason: (code && reasons[code]) || 'history-unavailable', failures,
          due: code === 'snapshot-conflict' || code === 'stale-generation' || code === 'stale-position' ? held : now() + retry });
      } catch { /* A previous committed status is the only reportable state. */ }
    } finally { signal = undefined; busy = false; }
  }
  return { tick };
}