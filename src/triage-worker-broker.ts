import { createServer, type IncomingMessage } from 'node:http';

export async function boundedJson(req: IncomingMessage, max: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > max) throw new Error('Body limit');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

export type Gateway = { url: URL; model: string; token?: string };
const optionalFields = ['n', 'stream', 'stream_options', 'response_format', 'temperature', 'top_p', 'max_tokens', 'max_completion_tokens', 'reasoning_effort'];

export async function openBroker(path: string, gateway: Gateway, signal: AbortSignal, maxRequests: number) {
  const lifetime = new AbortController();
  const shutdown = AbortSignal.any([signal, lifetime.signal]);
  let requests = 0, completed = 0, failed = false;
  const server = createServer({ requestTimeout: 5000, headersTimeout: 3000, maxHeaderSize: 8192, connectionsCheckingInterval: 1000 }, async (req, res) => {
    const downstream = new AbortController();
    res.on('close', () => downstream.abort());
    try {
      // Tirion looks up its model before asking. Answer from the fixed route; nothing goes upstream.
      if (req.method === 'GET' && req.url === '/v1/models' && !shutdown.aborted) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ object: 'list', data: [{ id: gateway.model, object: 'model', created: 0, owned_by: 'gateway' }] }));
        return;
      }
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || shutdown.aborted || ++requests > maxRequests) throw new Error();
      const input = await boundedJson(req, 512 * 1024) as Record<string, unknown>;
      if (!input || input.model !== gateway.model || !Array.isArray(input.messages) || input.messages.length > 32 ||
          !input.messages.every(m => m && ['system', 'developer', 'user', 'assistant'].includes(m.role) &&
            (typeof m.content === 'string' || (Array.isArray(m.content) && m.content.every((p: unknown) =>
              !!p && typeof p === 'object' && 'type' in p && p.type === 'text' && 'text' in p && typeof p.text === 'string')))) ||
          ('n' in input && input.n !== 1) || Object.keys(input).some(key => !['model', 'messages', ...optionalFields].includes(key)) ||
          ['max_tokens', 'max_completion_tokens'].some(key => key in input &&
            (typeof input[key] !== 'number' || !Number.isInteger(input[key]) || Number(input[key]) < 1 || Number(input[key]) > 4096))) throw new Error();
      const body = { ...input, model: gateway.model, messages: input.messages.map(m => ({ role: m.role,
        content: typeof m.content === 'string' ? m.content : m.content.map((p: { text: string }) => ({ type: 'text', text: p.text })) })) };
      if (!('max_tokens' in body) && !('max_completion_tokens' in body)) Object.assign(body, { max_tokens: 4096 });
      const response = await fetch(gateway.url, { method: 'POST', redirect: 'error',
        signal: AbortSignal.any([shutdown, downstream.signal]),
        headers: { 'content-type': 'application/json', ...(gateway.token ? { authorization: `Bearer ${gateway.token}` } : {}) },
        body: JSON.stringify(body) });
      if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error(); }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.length;
          if (bytes > 512 * 1024) throw new Error();
          chunks.push(value);
        }
      } finally { await reader.cancel().catch(() => {}); }
      completed++;
      res.setHeader('content-type', input.stream === true ? 'text/event-stream' : 'application/json');
      res.end(Buffer.concat(chunks));
    } catch {
      failed = true;
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  server.maxConnections = 8;
  server.setTimeout(50_000, socket => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  return { used: () => completed > 0 && !failed, close: () => new Promise<void>((resolve, reject) => {
    lifetime.abort();
    server.close(err => err ? reject(err) : resolve());
    server.closeAllConnections();
  }) };
}
