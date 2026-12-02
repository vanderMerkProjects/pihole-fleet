// Runs an operation on several instances and reports the outcome per instance.

import { Resolver } from 'node:dns/promises';
import type { InstanceResult } from '../../shared/types.js';
import { PiholeApiError, PiholeClient } from '../pihole/client.js';

export function errorResult(instance: string, err: unknown): InstanceResult<never> {
  if (err instanceof PiholeApiError) {
    return { instance, ok: false, error: err.message, hint: err.hint ?? appSudoHint(err) };
  }
  return { instance, ok: false, error: err instanceof Error ? err.message : String(err) };
}

function appSudoHint(err: PiholeApiError): string | undefined {
  if (err.status === 403 && /sudo|app/i.test(err.message)) {
    return 'This app password may not change settings. Enable webserver.api.app_sudo on this Pi-hole (Settings → All settings → Webserver and API).';
  }
  return undefined;
}

export interface HealthOptions {
  timeoutMs: number;
  probeName: string;
  // Pause before the first probe, so a restarting FTL isn't mistaken for the
  // old process still answering.
  initialDelayMs: number;
}

export class Fleet {
  private readonly clients: Map<string, PiholeClient>;
  readonly health: HealthOptions;

  constructor(clients: PiholeClient[], health: Partial<HealthOptions> = {}) {
    this.clients = new Map(clients.map((c) => [c.name, c]));
    this.health = {
      timeoutMs: health.timeoutMs ?? 60_000,
      probeName: health.probeName ?? 'pi.hole',
      initialDelayMs: health.initialDelayMs ?? 1500,
    };
  }

  names(): string[] {
    return [...this.clients.keys()];
  }

  list(): { name: string; url: string }[] {
    return [...this.clients.values()].map((c) => ({ name: c.name, url: c.url }));
  }

  get(name: string): PiholeClient {
    const c = this.clients.get(name);
    if (!c) throw new Error(`Unknown instance "${name}"`);
    return c;
  }

  // Resolves the target list: undefined means all instances, an empty array
  // means none (callers that filtered the list down to nothing get a no-op).
  targets(names?: string[]): PiholeClient[] {
    if (names === undefined) return [...this.clients.values()];
    return names.map((n) => this.get(n));
  }

  async runAll<T>(
    fn: (c: PiholeClient) => Promise<T>,
    names?: string[]
  ): Promise<InstanceResult<T>[]> {
    const targets = this.targets(names);
    return Promise.all(
      targets.map(async (c): Promise<InstanceResult<T>> => {
        try {
          return { instance: c.name, ok: true, data: await fn(c) };
        } catch (err) {
          return errorResult(c.name, err);
        }
      })
    );
  }

  // One instance at a time; after each successful step wait until the instance
  // answers again (API, and DNS if dnsAddress is configured) before touching
  // the next one, so the fleet never has every resolver restarting at once.
  // Stops at the first failure — remaining instances are reported as skipped.
  // Rolling operations (settings apply, DNS restart) are serialised across the
  // whole fleet, so two concurrent requests can never restart different
  // resolvers at the same time.
  private rolling: Promise<unknown> = Promise.resolve();
  private retired = false;

  // Called when a new instance list replaced this fleet (from inside its own
  // exclusive section): work still waiting for the lock is refused instead
  // of running against the old list.
  retire(): void {
    this.retired = true;
  }

  // Runs `fn` while holding the fleet-wide rolling lock. Use it when a
  // decision (e.g. checking an approved plan) must stay valid until the
  // writes it guards are done; call runSequentialLocked inside it.
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    this.held++;
    const run = this.rolling
      .then(() => {
        if (this.retired) throw new Error('The instances or backup settings were changed, so this was not run. Try again.');
        return fn();
      })
      .finally(() => {
      this.held--;
    });
    this.rolling = run.catch(() => undefined);
    return run;
  }

  // Exclusive operations running or waiting (a sync, a rolling change).
  private held = 0;
  get busy(): boolean {
    return this.held > 0;
  }

  runSequential<T>(
    fn: (c: PiholeClient) => Promise<T>,
    names?: string[],
    opts: { healthCheck?: boolean; healthTimeoutMs?: number } = {}
  ): Promise<InstanceResult<T>[]> {
    return this.exclusive(() => this.runSequentialLocked(fn, names, opts));
  }

  // Only call this from inside exclusive().
  async runSequentialLocked<T>(
    fn: (c: PiholeClient) => Promise<T>,
    names: string[] | undefined,
    opts: { healthCheck?: boolean; healthTimeoutMs?: number }
  ): Promise<InstanceResult<T>[]> {
    const targets = this.targets(names);
    const results: InstanceResult<T>[] = [];
    let failed = false;
    for (const c of targets) {
      if (failed) {
        results.push({ instance: c.name, ok: false, error: 'Skipped after an earlier failure', skipped: true });
        continue;
      }
      try {
        const data = await fn(c);
        if (opts.healthCheck) {
          await waitHealthy(c, opts.healthTimeoutMs ?? this.health.timeoutMs, this.health.initialDelayMs, this.health.probeName);
        }
        results.push({ instance: c.name, ok: true, data });
      } catch (err) {
        failed = true;
        results.push(errorResult(c.name, err));
      }
    }
    return results;
  }

  async logoutAll(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.logout()));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitHealthy(
  c: PiholeClient,
  timeoutMs: number,
  initialDelayMs = 1500,
  probeName = 'pi.hole'
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  // Give FTL a moment to begin restarting so we don't probe the old process.
  await sleep(initialDelayMs);
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      await c.getBlocking();
      if (c.dnsAddress) await dnsProbe(c.dnsAddress, probeName);
      return;
    } catch (err) {
      lastErr = err;
      await sleep(1000);
    }
  }
  throw new Error(
    `${c.name} did not become healthy within ${Math.round(timeoutMs / 1000)}s` +
      (lastErr instanceof Error ? `: ${lastErr.message}` : '')
  );
}

async function dnsProbe(address: string, name: string): Promise<void> {
  const r = new Resolver({ timeout: 2000, tries: 1 });
  // Accepts "1.2.3.4", "1.2.3.4:5353", "fd00::2" or "[fd00::2]:5353".
  r.setServers([address]);
  // Default pi.hole is answered locally by Pi-hole itself.
  await r.resolve4(name);
}
