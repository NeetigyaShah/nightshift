import { chatCompletionsModel, type ModelProvider } from '@future-agi/omega-core';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export type Excerpt = { id: string; file: string; line: number; text: string };
export type Finding = { path: string; operation: string; desired?: number | boolean; actual?: number | boolean };
export type TriageInput = { finding: Finding; sources: Excerpt[] };
type Analysis = { impact: string; citations: { source: string; quote: string }[] };
const unknown: Analysis = { impact: 'impact unknown', citations: [] };
const looksSensitive = /(?:\b(?:gh[pousr]_[\w]+|github_pat_[\w]+|sk-[\w-]{8,}|AKIA[A-Z0-9]{16})\b|\bBearer\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:password|secret|credential|token|api[-_ ]?key)\s*[=:]|https?:\/\/[^\s/@]+:[^\s/@]+@)/i;

export function modelSettings(env: NodeJS.ProcessEnv) {
  const baseUrl = env.NIGHTCREW_MODEL_BASE_URL?.trim(), model = env.NIGHTCREW_MODEL_ID?.trim(), key = env.NIGHTCREW_MODEL_API_KEY?.trim();
  if (!baseUrl || !model) throw new Error('No NightCrew model configured: set NIGHTCREW_MODEL_BASE_URL and NIGHTCREW_MODEL_ID (and NIGHTCREW_MODEL_API_KEY for HTTPS)');
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new Error('Invalid NightCrew model base URL'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || !['https:', ...(loopback ? ['http:'] : [])].includes(url.protocol) ||
      url.pathname.replace(/\/$/, '').endsWith('/chat/completions')) throw new Error('Use a credential-free HTTPS model base URL, or HTTP on loopback; omit /chat/completions');
  if (!key && !loopback) throw new Error('No NightCrew model API key configured: set NIGHTCREW_MODEL_API_KEY');
  if (!/^[a-zA-Z0-9._:/@-]{1,150}$/.test(model) || (key && (/[\s\x00-\x1f]/.test(key) || model.includes(key) || url.href.includes(key)))) throw new Error('Invalid NightCrew model settings');
  return { baseUrl: url.href.replace(/\/$/, ''), model, key };
}

export function withoutCredentials(text: string, key?: string) {
  return !looksSensitive.test(text) && (!key || !text.includes(key));
}

export async function readTriageSources(checkout: string, files: string[], finding: Finding, key?: string): Promise<Excerpt[]> {
  if (files.length > 8) throw new Error('Select at most eight Markdown documents with --doc');
  const result: Excerpt[] = [];
  const visited = new Set<string>();
  const pointer = /^(?:\/[A-Za-z0-9_-]+)+$/.test(finding.path) ? finding.path : undefined;
  const dotted = pointer?.slice(1).replaceAll('/', '.');
  for (const file of files) {
    if (!/^[\w./ -]+\.md$/i.test(file) || file.split('/').some(part => !part || part.startsWith('.')) || isAbsolute(file)) throw new Error('Select repository-relative Markdown documents with --doc');
    let path: string;
    try { path = await realpath(resolve(checkout, file)); } catch { throw new Error('Selected triage document could not be opened'); }
    const local = relative(checkout, path);
    if (!local || isAbsolute(local) || local.split(sep).some(part => part.startsWith('.')) || !/\.md$/i.test(local) || !withoutCredentials(local, key)) throw new Error('Selected triage document is not a safe Markdown file inside the checkout');
    if (visited.has(path)) continue;
    visited.add(path);
    try {
      const handle = await open(path, 'r');
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 64 * 1024) throw new Error();
        const buffer = Buffer.alloc(64 * 1024 + 1);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead === buffer.length) throw new Error();
        const source = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
        if (source.includes('\0')) throw new Error();
        const lines = source.split(/\r?\n/);
        if (pointer && dotted) {
          const terms = new Set([pointer.toLowerCase(), dotted.toLowerCase()]);
          for (const [index, line] of lines.entries()) {
            const words = line.toLowerCase().match(/[\w./-]+/g) ?? [];
            const text = line.trim();
            if (result.length < 16 && text.length <= 500 && words.some(word => terms.has(word.replace(/\.$/, ''))) && withoutCredentials(text, key)) {
              result.push({ id: `D${result.length + 1}`, file: local.split(sep).join('/'), line: index + 1, text });
            }
          }
        }
      } finally { await handle.close(); }
    } catch { throw new Error('Selected triage document must be a readable UTF-8 Markdown file of at most 64 KiB'); }
  }
  return result;
}

function validateAnswer(raw: unknown, sources: Excerpt[], key?: string): Analysis {
  if (typeof raw !== 'string' || raw.length > 6000 || !withoutCredentials(raw, key)) throw new Error('Invalid model answer');
  const answer = JSON.parse(raw) as Analysis | null;
  if (!answer || typeof answer.impact !== 'string' || !Array.isArray(answer.citations)) throw new Error('Invalid model answer');
  const impact = answer.impact.trim();
  if (!impact || impact.length > 500 || /[\x00-\x1f]/.test(impact) || !withoutCredentials(impact, key)) throw new Error('Invalid model answer');
  if (!sources.length || impact.toLowerCase() === unknown.impact || answer.citations.length < 1 || answer.citations.length > 3) return unknown;
  const citations: Analysis['citations'] = [];
  for (const citation of answer.citations) {
    const excerpt = citation && sources.find(source => source.id === citation.source);
    if (!excerpt || typeof citation.quote !== 'string' || citation.quote.trim().length < 12 || !excerpt.text.includes(citation.quote)) return unknown;
    citations.push({ source: excerpt.id, quote: citation.quote });
  }
  return { impact, citations };
}

export function triageProvider(settings: ReturnType<typeof modelSettings>, sources: Excerpt[], fetchModel: typeof fetch = fetch): ModelProvider {
  const adapter = chatCompletionsModel({ id: 'nightcrew-model', baseUrl: settings.baseUrl, model: settings.model,
    apiKey: settings.key, timeoutMs: 60_000, totalTimeoutMs: 60_000, retry: false,
    fetch: (input, init) => fetchModel(input, { ...init, redirect: 'error' }),
  });
  return {
    id: adapter.id, supports: ['text'],
    async generate(request) {
      if (request.tools.length) throw new Error('Read-only triage agents have no tools');
      let response;
      try { response = await adapter.generate(request); } catch { throw new Error('NightCrew model request failed; check the endpoint, model and project credentials'); }
      // Never hand raw provider errors, extra output fields, reasoning or metadata to the workflow journal.
      try {
        if (response.decline || response.truncation || response.toolCalls?.length) throw new Error();
        return { content: JSON.stringify(validateAnswer(response.content, sources, settings.key)) };
      } catch { throw new Error('NightCrew model did not return a safe structured triage answer'); }
    },
  };
}

export function renderHandover(input: TriageInput, content: string): string {
  const result = JSON.parse(content) as Analysis;
  const { finding, sources } = input;
  const values = finding.desired !== undefined && finding.actual !== undefined
    ? `expected ${finding.desired}, actual ${finding.actual}` : finding.operation;
  return ['Triage handover — human review required', `Snapshot finding: ${finding.path} (${values}).`,
    `Investigator: ${result.impact}`, ...result.citations.map(citation => {
      const source = sources.find(excerpt => excerpt.id === citation.source)!;
      return `- ${source.file}:${source.line} — “${citation.quote}”`;
    }), 'This is snapshot evidence, not a runtime check. No changes were made.'].join('\n');
}
