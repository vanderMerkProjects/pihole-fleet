import { createApp } from './app.js';
import { loadConfig, validateConfig } from './config.js';

const cfg = loadConfig();
const problems = validateConfig(cfg);
if (problems.length) {
  for (const p of problems) console.error(`config: ${p}`);
  process.exit(1);
}

const { app, fleet, sync } = createApp(cfg);
const methods = [
  cfg.auth.local && 'local login',
  cfg.auth.oidc && 'OIDC',
  cfg.auth.cfAccess && 'Cloudflare Access',
  cfg.auth.disabled && 'NO AUTH (AUTH_DISABLED=true)',
].filter(Boolean);

const server = app.listen(cfg.port, () => {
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
  sync.stop();
  // Let a running sync, settings change or rolling restart finish first.
  await Promise.race([fleet.exclusive(async () => undefined), new Promise((r) => setTimeout(r, 120_000))]);
  await Promise.race([fleet.logoutAll(), new Promise((r) => setTimeout(r, 5000))]);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
