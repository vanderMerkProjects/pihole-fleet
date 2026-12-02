import type { PiholeClient } from '../../src/server/pihole/client.js';

// Waits until an instance answers steadily. FTL may still be restarting from
// an earlier suite's config change, and right after such a change the old
// process can answer once before it goes down, so one answer isn't enough.
export async function waitReady(c: PiholeClient, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let streak = 0;
  for (;;) {
    try {
      await c.getBlocking();
      streak++;
      if (streak >= 4) return;
    } catch (err) {
      streak = 0;
      if (Date.now() > deadline) throw err;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}
