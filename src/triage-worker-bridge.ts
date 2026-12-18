// Image entrypoint only. Carries bytes between container loopback and the per-run broker socket.
import { spawn } from 'node:child_process';
import { createConnection, createServer } from 'node:net';
import { copyFile, mkdir } from 'node:fs/promises';

await mkdir('/home/ask/.tirion/config', { recursive: true, mode: 0o700 });
await copyFile('/opt/ask/user-settings.toml', '/home/ask/.tirion/config/user-settings.toml');
const bridge = createServer(client => {
  const upstream = createConnection('/broker/model.sock');
  client.on('error', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
  client.on('close', () => upstream.destroy());
  upstream.on('close', () => client.end());
  client.pipe(upstream).pipe(client);
});
bridge.maxConnections = 8;
await new Promise<void>((resolve, reject) => {
  bridge.once('error', reject);
  bridge.listen(8765, '127.0.0.1', resolve);
});
const tirion = spawn('/opt/ask/tirion', process.argv.slice(2), {
  stdio: 'inherit', cwd: '/work', env: { HOME: '/home/ask', TIRION_HOME: '/home/ask/.tirion', PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
});
tirion.once('error', () => process.exit(1));
tirion.once('close', code => process.exit(code ?? 1));
