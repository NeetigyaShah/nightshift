// Copy open issues from a public source into your own fork, without contacting anyone upstream.
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { githubRest, type GitHubRest } from '../src/github-rest.ts';
import { record } from '../src/issue-triage-config.ts';
import { ownedFork, readProfile, type TargetProfile } from '../src/target-profile.ts';

const importMarker = (source: string, number: number) => `<!-- nightcrew-import ${source} ${number} -->`;
const zero = '\u200b';
/** Break every form GitHub would turn into a mention, notification or cross-reference. */
const inert = (text: string) => text.replace(/<!--[\s\S]*?-->/g, '').replace(/@(?=[a-z\d])/gi, `@${zero}`)
  .replace(/#(?=\d)/g, `#${zero}`).replace(/\bGH-(?=\d)/gi, `GH-${zero}`)
  .replace(/\b(?:www\.)?github\.com(?=[/:])/gi, 'redirect.github.com');
/** Top-level fences stay byte-exact because GitHub creates no references inside code; everything else is made inert. */
export function quoteBody(text: string): string {
  const out: string[] = [];
  let prose: string[] = [], fence: { mark: string; lines: string[] } | undefined;
  const flush = () => { if (prose.length) out.push(inert(prose.join('\n'))); prose = []; };
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (fence) {
      fence.lines.push(line);
      const close = /^(`{3,}|~{3,})\s*$/.exec(line)?.[1];
      // The blank lines end any surrounding HTML block, so GitHub reads this as code too.
      if (close && close[0] === fence.mark[0] && close.length >= fence.mark.length) { out.push('', ...fence.lines, ''); fence = undefined; }
      continue;
    }
    const open = /^(`{3,})[^`]*$|^(~{3,})/.exec(line);
    // Never open code inside an HTML comment: a later "-->" could expose it.
    if (open && prose.join('\n').lastIndexOf('<!--') <= prose.join('\n').lastIndexOf('-->')) { flush(); fence = { mark: (open[1] ?? open[2])!, lines: [line] }; }
    else prose.push(line);
  }
  if (fence) prose.push(...fence.lines); // An unclosed fence is not trusted to be code.
  flush();
  return out.join('\n');
}

export async function importIssues(api: GitHubRest, profile: TargetProfile, options: { limit: number; label?: string; apply: boolean;
  pause?: () => Promise<unknown>; log?: (line: string) => void }) {
  const { userId } = await ownedFork(api, profile);
  const pause = options.pause ?? (() => delay(8_000)); // Stays under GitHub's 500 creations per hour.
  const log = options.log ?? console.log;
  const pages = async function* (path: string) {
    for (let page = 1; page <= 100; page++) {
      const rows = await api(`${path}&per_page=100&page=${page}`);
      if (!Array.isArray(rows)) throw new Error('Unexpected issue list');
      yield* rows.map(record).filter(row => row && !row.pull_request) as Record<string, unknown>[];
      if (rows.length < 100) return;
    }
    throw new Error('Issue list too long');
  };
  const done = new Set<number>();
  for await (const row of pages(`/repos/${profile.target}/issues?state=all`)) {
    if (String(record(row.user)?.id) !== userId) continue; // Nobody else can mark an issue as already copied.
    const match = /<!-- nightcrew-import (\S+) (\d+) -->\s*$/.exec(String(row.body ?? ''));
    if (match?.[1]?.toLowerCase() === profile.source.toLowerCase()) done.add(Number(match[2]));
  }
  let created = 0;
  const label = options.label ? `&labels=${encodeURIComponent(options.label)}` : '';
  for await (const row of pages(`/repos/${profile.source}/issues?state=open&sort=created&direction=desc${label}`)) {
    if (created >= options.limit) break;
    const number = Number(row.number);
    if (!Number.isSafeInteger(number) || typeof row.title !== 'string' || done.has(number)) continue;
    const author = String(record(row.user)?.login ?? 'ghost').replace(/[^\w[\]-]/g, '');
    const body = `Copied from [${profile.source} issue ${number}](https://redirect.github.com/${profile.source}/issues/${number}), reported by \`${author}\`. This copy is for NightCrew in this fork; the original is untouched.\n\n---\n\n` +
      `${quoteBody(String(row.body ?? '')).slice(0, 60_000)}\n\n${importMarker(profile.source, number)}`;
    if (options.apply) {
      if (created) await pause();
      const made = record(await api(`/repos/${profile.target}/issues`, { title: inert(row.title).slice(0, 250), body }));
      log(`imported ${number} as ${made?.number}`);
    } else log(`would import ${number}: ${row.title}`);
    done.add(number);
    created++;
  }
  return { created, alreadyPresent: done.size - created };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { target: { type: 'string', default: 'prettier' }, limit: { type: 'string', default: '25' },
    label: { type: 'string' }, apply: { type: 'boolean', default: false } } });
  const limit = Number(values.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2000) throw new Error('--limit must be 1 to 2000');
  const result = await importIssues(githubRest(process.env.GH_TOKEN), await readProfile(values.target), { limit, label: values.label, apply: values.apply });
  console.log(JSON.stringify({ ...result, applied: values.apply }));
}
