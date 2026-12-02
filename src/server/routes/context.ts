import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import type { AuditLog } from '../audit.js';
import type { AppConfig } from '../config.js';
import type { Fleet } from '../fleet/fleet.js';

export interface Ctx {
  cfg: AppConfig;
  fleet: Fleet;
  audit: AuditLog;
}

// The UI sends [] for "all instances"; normalise that to undefined so the fleet
// can treat an explicit empty list as "none".
export const instancesSchema = z
  .array(z.string().min(1))
  .optional()
  .transform((v) => (v && v.length > 0 ? v : undefined));

export function userOf(req: Request): string {
  return req.session?.u ?? 'unknown';
}

// Validates the body with zod; responds 400 on failure.
export function parseBody<T extends z.ZodType>(schema: T, req: Request, res: Response): z.infer<T> | null {
  const r = schema.safeParse(req.body);
  if (!r.success) {
    res.status(400).json({ error: 'Invalid request', issues: r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
    return null;
  }
  return r.data;
}

// Rejects unknown instance names with 400; returns false when it responded.
export function checkInstances(ctx: Ctx, names: string[] | undefined, res: Response): boolean {
  const known = new Set(ctx.fleet.names());
  const unknown = (names ?? []).filter((n) => !known.has(n));
  if (unknown.length) {
    res.status(400).json({ error: `Unknown instance(s): ${unknown.join(', ')}` });
    return false;
  }
  return true;
}

type Handler = (req: Request, res: Response) => Promise<void>;
export const wrap =
  (fn: Handler) =>
  (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res).catch(next);
  };

// Runs `fn` over items with at most `limit` in flight.
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      out[idx] = await fn(items[idx] as T);
    }
  });
  await Promise.all(workers);
  return out;
}
