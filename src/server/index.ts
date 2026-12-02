import { createServer } from 'node:http';
import { loadConfig } from './config.js';
import { Runtime, StartupError } from './runtime.js';

let runtime: Runtime;
try {
  runtime = await Runtime.start(loadConfig());
} catch (err) {
  const problems = err instanceof StartupError ? err.problems : [err instanceof Error ? err.message : String(err)];
  for (const p of problems) console.error(`config: ${p}`);
  process.exit(1);
}

const cfg = runtime.config;
const server = createServer(runtime.handle);
server.listen(cfg.port, () => {
  if (runtime.setupCode) {
    console.log(
      [
        '',
        '  ┌──────────────────────────────────────────────────────────┐',
        '  │  pihole-fleet first-run setup                            │',
        `  │  Open ${`${cfg.baseUrl}/setup`.padEnd(51)}│`,
        `  │  Setup code: ${runtime.setupCode.padEnd(44)}│`,
        '  │  (a new code is printed on every start until setup is    │',
        '  │  done)                                                   │',
        '  └──────────────────────────────────────────────────────────┘',
        '',
      ].join('\n')
    );
    return;
  }
  const a = cfg.auth;
  const methods = [
    a.local && 'local login',
    a.oidc && 'OIDC',
    a.cfAccess && 'Cloudflare Access',
    a.disabled && 'NO LOGIN',
  ].filter(Boolean);
  console.log(
    `pihole-fleet listening on :${cfg.port} — ${cfg.instances.length} instance(s): ` +
      `${cfg.instances.map((i) => i.name).join(', ')}; auth: ${methods.join(', ')}`
  );
});

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, shutting down`);
  // Let in-flight requests (e.g. a rolling settings apply) finish first, then
  // free the Pi-hole API sessions we hold.
  const drained = new Promise<void>((resolve) => server.close(() => { resolve(); }));
  server.closeIdleConnections();
  await Promise.race([drained, new Promise((r) => setTimeout(r, 90_000))]);
  await runtime.stop();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
