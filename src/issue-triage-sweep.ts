import { hashTriage, id, record, utc } from './issue-triage-config.ts';
import { pageLimit, type IssueGitHub } from './issue-triage-github.ts';
import { TriageFault } from './issue-triage-http.ts';
import { overlapMs, settlingMs } from './issue-triage-intake.ts';
import type { TriageJournal } from './issue-triage-journal.ts';

const perPage = 30;
const unstable = () => new TriageFault('github-pagination-unstable', 15_000);
type Cursor = { since: string; ceiling: string; page: number; boundary: string | null };
type Batch = { rows: unknown[]; cursor: Cursor | null; watermark: string };

export function createIssueSweep(journal: Pick<TriageJournal, 'db' | 'scope'>) {
  const { db, scope } = journal;
  db.exec(`CREATE TABLE IF NOT EXISTS issue_triage_v1_sweep (
    scope TEXT PRIMARY KEY, since TEXT NOT NULL, ceiling TEXT NOT NULL, page INTEGER NOT NULL, boundary TEXT)`);
  return {
    load: () => db.prepare('SELECT since,ceiling,page,boundary FROM issue_triage_v1_sweep WHERE scope=?').get(scope) as Cursor | undefined,
    // Called inside admitPoll: a crash cannot commit an offset without the cases it covers.
    save(cursor: Cursor | null) {
      if (cursor) db.prepare(`INSERT INTO issue_triage_v1_sweep VALUES(?,?,?,?,?) ON CONFLICT(scope) DO UPDATE SET
        since=excluded.since,ceiling=excluded.ceiling,page=excluded.page,boundary=excluded.boundary`)
        .run(scope, cursor.since, cursor.ceiling, cursor.page, cursor.boundary);
      else db.prepare('DELETE FROM issue_triage_v1_sweep WHERE scope=?').run(scope);
    },
  };
}

export async function readIssueSweep(read: IssueGitHub['issuePage'], saved: Cursor | undefined,
  startAt: string, previous: string, now: number): Promise<Batch> {
  const cursor = saved ?? {
    since: new Date(Math.max(Date.parse(startAt) - 1_000, Date.parse(previous) - overlapMs)).toISOString(),
    // Do not chase a moving tail: the next sweep covers updates beyond this fixed horizon.
    ceiling: new Date(Math.max(Date.parse(previous), now - settlingMs)).toISOString(),
    page: 1, boundary: null,
  };
  async function readPage(page: number) {
    const rows = await read(cursor.since, page, perPage);
    if (!Array.isArray(rows) || rows.length > perPage) throw new TriageFault('unexpected-github-page');
    const entries = rows.map(raw => {
      const row = record(raw), key = id(row?.id), number = id(row?.number), updated = utc(row?.updated_at);
      if (!row || !key || !number || !updated) throw new TriageFault('unverifiable-issue-snapshot');
      const user = record(row.user);
      return { key, number, updated, revision: [row.title, row.body, row.state, row.locked, row.html_url,
        user?.id, user?.type, Object.hasOwn(row, 'pull_request'), row.labels] };
    });
    // Identical repeated deliveries in a complete single page cannot shift an offset.
    // Keep the raw digest for the stability check and the raw length for pagination.
    const unique = page === 1 && rows.length < perPage
      ? [...new Map(entries.map(entry => [hashTriage(entry), entry])).values()] : entries;
    return { page, rows, entries: unique, digest: hashTriage(entries) };
  }

  const pages: Awaited<ReturnType<typeof readPage>>[] = [];
  const ids = new Set<string>(), numbers = new Set<string>();
  let lastUpdated = '', complete = false;
  for (let offset = 0; offset < pageLimit; offset++) {
    const data = await readPage(cursor.page + offset);
    pages.push(data);
    if (offset === 0 && cursor.boundary !== null && data.digest !== cursor.boundary) {
      // A deletion, update or tie reorder shifted the offset. Rewind the same horizon, not
      // the watermark, and let durable revision dedupe absorb already admitted work.
      if ((await readPage(data.page)).digest !== data.digest) throw unstable();
      return { rows: [], cursor: { ...cursor, page: 1, boundary: null }, watermark: previous };
    }
    for (const { key, number, updated } of data.entries) {
      if (ids.has(key) || numbers.has(number) || updated < lastUpdated) throw unstable();
      ids.add(key); numbers.add(number); lastUpdated = updated;
    }
    // Equality is not a boundary: a whole cohort can share a GitHub timestamp.
    complete = data.rows.length < perPage || lastUpdated > cursor.ceiling;
    if (complete) break;
  }
  // Verify even short/empty pages. Reading backwards brackets adjacent offset reads.
  for (let i = pages.length - 1; i >= 0; i--) {
    const data = pages[i]!;
    if ((await readPage(data.page)).digest !== data.digest) throw unstable();
  }
  const last = pages.at(-1)!;
  return {
    rows: pages.slice(cursor.boundary === null ? 0 : 1).flatMap(data => data.rows),
    cursor: complete ? null : { ...cursor, page: last.page, boundary: last.digest },
    watermark: complete ? cursor.ceiling : previous,
  };
}
