// Local HTTPS stand-in for a Chat Completions model, for the Linux setup check only.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';

const answer = JSON.stringify({ classification: { value: 'undetermined', citations: [] }, labels: [], answers: [] });
createServer({ key: readFileSync(process.argv[2]), cert: readFileSync(process.argv[3]) }, async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const input = raw ? JSON.parse(raw) : {};
  const authorized = req.headers.authorization === 'Bearer fixture-model-key';
  console.log(req.method, req.url, authorized, Object.keys(input).join());
  if (!authorized || req.url !== '/v1/chat/completions') { res.writeHead(403).end(); return; }
  const chunk = (delta, finish_reason) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: input.model,
    choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  res.setHeader('content-type', 'text/event-stream');
  res.end(chunk({ role: 'assistant', content: answer }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
}).listen(9443, '127.0.0.1');
