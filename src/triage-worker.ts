import { readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import type { ServerResponse } from 'node:http';
import { boundedJson } from './triage-worker-broker.ts';
import { createLinuxRunner } from './triage-worker-linux.ts';
import { createWorkerProtocol } from './triage-worker-protocol.ts';

function send(res: ServerResponse, status: number, body: object) {
  if (res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function main() {
  if (process.platform !== 'linux') throw new Error('Linux required');
  const env = (name: string) => {
    const value = process.env[name];
    if (!value) throw new Error('Incomplete worker configuration');
    return value;
  };
  const route = env('TRIAGE_ROUTE');
  const token = env('NIGHTCREW_TRIAGE_WORKER_TOKEN');
  const port = Number(env('TRIAGE_PORT'));
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !/^[a-zA-Z0-9_.-]{1,128}$/.test(route)) throw new Error('Invalid worker configuration');
  const key = await readFile(env('TRIAGE_TLS_KEY'));
  const cert = await readFile(env('TRIAGE_TLS_CERT'));
  const runner = await createLinuxRunner({ imageId: env('TRIAGE_IMAGE_ID'), scratch: env('TRIAGE_SCRATCH'), gateway: {
    url: new URL(env('TRIAGE_GATEWAY_URL')), model: env('TRIAGE_GATEWAY_MODEL'), token: process.env.TRIAGE_GATEWAY_TOKEN,
  } });
  const worker = createWorkerProtocol({ token, route, runner });
  const server = createServer({ key, cert, minVersion: 'TLSv1.2', handshakeTimeout: 5000,
    maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 6000, connectionsCheckingInterval: 1000, keepAliveTimeout: 2000 }, async (req, res) => {
    const auth = req.headers.authorization;
    if (!worker.authorize(auth)) {
      res.setHeader('connection', 'close');
      send(res, 401, { error: 'unauthorized' });
      return;
    }
    if (req.method !== 'POST' || req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      res.setHeader('connection', 'close');
      send(res, 400, { error: 'invalid-request' });
      return;
    }
    const disconnect = new AbortController();
    res.once('close', () => disconnect.abort());
    const upload = setTimeout(() => req.destroy(), 5000);
    let input: unknown;
    try { input = await boundedJson(req, 810 * 1024); }
    catch { send(res, 400, { error: 'invalid-request' }); return; }
    finally { clearTimeout(upload); }
    if (disconnect.signal.aborted) return;
    try {
      const { status, body } = await worker.handle(req.url ?? '', auth, input, disconnect.signal);
      send(res, status, body);
    } catch { send(res, 503, { error: 'worker-unavailable' }); }
  });
  server.maxConnections = 32;
  server.maxRequestsPerSocket = 32;
  server.on('checkContinue', (_req, res) => {
    res.setHeader('connection', 'close');
    send(res, 417, { error: 'invalid-request' });
  });
  const sweep = setInterval(worker.sweep, 1000);
  const stop = () => {
    clearInterval(sweep);
    worker.stop();
    server.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  server.on('error', () => { process.stderr.write('Triage worker listener failed\n'); process.exitCode = 1; stop(); });
  server.listen(port, env('TRIAGE_BIND_HOST'));
}

main().catch(error => {
  // Configuration errors carry fixed text or a local path, never a credential.
  process.stderr.write(`Triage worker startup refused: ${error instanceof Error ? error.message : 'unknown'}\n`);
  process.exitCode = 1;
});
