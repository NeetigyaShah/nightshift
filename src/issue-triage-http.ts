export class TriageFault extends Error {
  readonly reason: string;
  readonly delayMs: number | undefined;
  constructor(reason: string, delayMs?: number) {
    super(reason);
    this.reason = reason;
    this.delayMs = delayMs;
  }
}

const limitResponse = async (response: Response, max: number): Promise<unknown> => {
  if (!response.body || Number(response.headers.get('content-length')) > max) {
    await response.body?.cancel().catch(() => {});
    throw new TriageFault('response-size-or-format');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      received += chunk.value.byteLength;
      if (received > max) throw new TriageFault('response-size-or-format');
      chunks.push(chunk.value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof TriageFault) throw error;
    throw new TriageFault('response-size-or-format');
  } finally { reader.releaseLock(); }
};

export function retryDelay(response: Response): number | undefined {
  const retry = response.headers.get('retry-after');
  const reset = response.headers.get('x-ratelimit-reset');
  if (response.status !== 429 && !(response.status === 403 && (retry || response.headers.get('x-ratelimit-remaining') === '0')) && response.status < 500) return;
  const retryMs = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : retry ? Date.parse(retry) - Date.now() : NaN;
  const resetMs = reset ? Number(reset) * 1000 - Date.now() : NaN;
  const delay = Number.isFinite(retryMs) ? retryMs : Number.isFinite(resetMs) ? resetMs : 60_000;
  return Math.max(1_000, delay);
}

export async function requestJson(fetcher: typeof fetch, origin: string, path: string, token: string,
  options: { method?: 'GET' | 'POST'; input?: unknown; max?: number; timeout?: number; github?: boolean } = {}): Promise<unknown> {
  const url = new URL(path, origin);
  if (!path.startsWith('/') || url.origin !== origin || url.hash || !/^[A-Za-z0-9_.-]{1,8192}$/.test(token)) throw new TriageFault('untrusted-transport');
  const signal = AbortSignal.timeout(options.timeout ?? 15_000);
  let response: Response;
  try {
    response = await fetcher(url, { method: options.method ?? 'GET', redirect: 'error', signal, cache: 'no-store',
      headers: { authorization: `Bearer ${token}`, accept: options.github ? 'application/vnd.github+json' : 'application/json',
        ...(options.github ? { 'x-github-api-version': '2022-11-28', 'user-agent': 'NightCrew-Issue-Triage' } : {}),
        ...(options.input !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(options.input !== undefined ? { body: JSON.stringify(options.input) } : {}) });
  } catch { throw new TriageFault('transport-unavailable', 15_000); }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const delay = retryDelay(response);
    if (options.github && options.method === 'POST' && delay !== undefined &&
        (response.status === 429 || response.status === 403)) {
      throw new TriageFault('github-write-rate-rejected', delay);
    }
    throw new TriageFault(delay === undefined ? 'scope-or-request-refused' : 'upstream-backoff', delay);
  }
  return limitResponse(response, options.max ?? 1024 * 1024);
}
