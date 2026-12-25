// API tokens: random values of which only a SHA-256 hash is kept (in
// DATA_DIR/app-settings.json, or as `sha256` in the config file). The token
// itself is shown once, when it is created.

import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { siteIdSchema } from '../sites.js';
import { API_SCOPES, API_TOKEN_PREFIX, type ApiScope, type ApiTokenView } from '../../shared/api.js';

export const TOKEN_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;

export const tokenNameSchema = z
  .string()
  .trim()
  .regex(TOKEN_NAME, 'Use 1 to 64 letters, digits, spaces, dots, dashes or underscores, starting with a letter or digit');
export const scopesSchema = z
  .array(z.enum(API_SCOPES))
  .min(1, 'Choose at least one scope')
  .transform((s) => API_SCOPES.filter((x) => s.includes(x)));
// The sites a token may use: ids, or "all". Left out: the original site.
export const tokenSitesSchema = z.union([z.literal('all'), z.array(siteIdSchema).min(1, 'Choose at least one site')]);
const sha256Schema = z
  .string({ error: 'must be a SHA-256 hash in quotes' })
  .regex(/^[0-9a-f]{64}$/, 'must be 64 lowercase hex characters (a SHA-256 hash)');

// As stored by the app.
export const storedTokenSchema = z.object({
  name: tokenNameSchema,
  scopes: scopesSchema,
  sha256: sha256Schema,
  created: z.string(),
  createdBy: z.string(),
  expires: z.string().nullable(),
  // Missing in tokens made before there were several sites.
  sites: tokenSitesSchema.optional(),
});
export type StoredToken = z.infer<typeof storedTokenSchema>;

// In the config file (`api.tokens`).
export const fileTokensSchema = z
  .object({
    tokens: z
      .array(
        z.object({
          name: tokenNameSchema,
          scopes: scopesSchema,
          sha256: sha256Schema,
          expires: z.iso.datetime({ offset: true }).optional(),
          sites: tokenSitesSchema.optional(),
        })
      )
      .optional(),
  })
  .optional();

export interface ApiTokenConfig {
  name: string;
  scopes: ApiScope[];
  sha256: string;
  source: 'env' | 'app';
  created: string | null;
  createdBy: string | null;
  expires: string | null;
  sites?: 'all' | string[] | undefined;
}

export function loadFileTokens(raw: unknown): ApiTokenConfig[] {
  const parsed = fileTokensSchema.parse(raw);
  const tokens = parsed?.tokens ?? [];
  const seen = new Set<string>();
  const hashes = new Set<string>();
  for (const t of tokens) {
    const name = String(t.name);
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error(`API token name "${name}" is used twice in the config file`);
    // One token can only have one set of scopes.
    if (hashes.has(t.sha256)) throw new Error(`API token "${name}" has the same sha256 as another token in the config file`);
    seen.add(key);
    hashes.add(t.sha256);
  }
  return tokens.map((t) => ({
    name: t.name,
    scopes: t.scopes,
    sha256: t.sha256,
    source: 'env',
    created: null,
    createdBy: null,
    expires: t.expires ? new Date(t.expires).toISOString() : null,
    ...(t.sites === undefined ? {} : { sites: t.sites }),
  }));
}

// Config file tokens win over stored ones of the same name (names compare
// case-insensitively), as the environment does elsewhere.
export function resolveTokens(fromFile: ApiTokenConfig[], stored: StoredToken[] | undefined): { tokens: ApiTokenConfig[]; warnings: string[] } {
  const tokens = [...fromFile];
  const names = new Set(fromFile.map((t) => t.name.toLowerCase()));
  const hashes = new Set(fromFile.map((t) => t.sha256));
  const warnings: string[] = [];
  for (const t of stored ?? []) {
    if (names.has(t.name.toLowerCase())) {
      warnings.push(`API token "${t.name}" is also set in the config file, which wins.`);
      continue;
    }
    if (hashes.has(t.sha256)) {
      warnings.push(`API token "${t.name}" is the same token as one in the config file, which wins.`);
      continue;
    }
    names.add(t.name.toLowerCase());
    hashes.add(t.sha256);
    tokens.push({ ...t, source: 'app' });
  }
  return { tokens, warnings };
}

// SHA-256 rather than a slow password hash: a token is 256 random bits, so
// there is nothing to guess, and the hash must stay the same to look the
// token up (and to be written in the config file).
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function newToken(): { token: string; sha256: string } {
  const token = `${API_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  return { token, sha256: hashToken(token) };
}

// Changes with the token's value, name or access. A request to change a token
// names the one it was shown, so it can't hit a later token of the same name.
export function tokenRevision(t: Pick<ApiTokenConfig, 'name' | 'scopes' | 'sha256' | 'sites'>): string {
  const shown = JSON.stringify([t.name, t.scopes, t.sites ?? null, t.sha256]);
  return createHash('sha256').update(shown, 'utf8').digest('hex').slice(0, 32);
}

export type TokenCheck = { ok: true; token: ApiTokenConfig } | { ok: false; reason: 'unknown' | 'expired' };

// The tokens in use. Kept across app rebuilds; a change replaces the list,
// so a removed token stops working at once.
export class TokenStore {
  private byHash = new Map<string, ApiTokenConfig>();
  private readonly lastUsed = new Map<string, string>();

  constructor(tokens: ApiTokenConfig[]) {
    this.reconfigure(tokens);
  }

  reconfigure(tokens: ApiTokenConfig[]): void {
    this.byHash = new Map(tokens.map((t) => [t.sha256, t]));
  }

  get size(): number {
    return this.byHash.size;
  }

  // Looks the token up by its hash: an unguessable 256-bit value, so the
  // lookup reveals nothing usable through timing.
  check(token: string, now = new Date()): TokenCheck {
    const t = this.byHash.get(hashToken(token));
    if (!t) return { ok: false, reason: 'unknown' };
    if (t.expires && Date.parse(t.expires) <= now.getTime()) return { ok: false, reason: 'expired' };
    this.lastUsed.set(t.sha256, now.toISOString());
    return { ok: true, token: t };
  }

  // Whether a token that was let in earlier may still manage sites.
  managesSites(token: ApiTokenConfig, now = new Date()): boolean {
    const t = this.byHash.get(token.sha256);
    if (!t || (t.expires && Date.parse(t.expires) <= now.getTime())) return false;
    return t.sites === 'all' && t.scopes.includes('sites');
  }

  views(now = new Date()): ApiTokenView[] {
    return [...this.byHash.values()].map((t) => ({
      name: t.name,
      revision: tokenRevision(t),
      scopes: [...t.scopes],
      source: t.source,
      created: t.created,
      createdBy: t.createdBy,
      expires: t.expires,
      expired: Boolean(t.expires && Date.parse(t.expires) <= now.getTime()),
      sites: t.sites ?? null,
      lastUsed: this.lastUsed.get(t.sha256) ?? null,
    }));
  }
}
