// Generic OpenID Connect login (authorization code + PKCE). Works with
// Authentik, Authelia, Keycloak, Google, Entra ID, …

import * as client from 'openid-client';
import { own } from '../../shared/safe.js';
import { allowlistValue, DEFAULT_ALLOWLIST_CLAIM, isNameClaim, type OidcConfig } from '../config.js';

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

// The email of a claim set, but only when that same claim set marks it
// verified: a verification flag never vouches for an email from elsewhere.
// Only a boolean `true` counts, unless the provider is known to send the
// string "true" (e.g. AWS Cognito) and the operator opted in.
export function verifiedEmailOf(claims: Record<string, unknown>, acceptString = false): string | undefined {
  const email = str(claims.email)?.toLowerCase();
  const verified = claims.email_verified === true || (acceptString && claims.email_verified === 'true');
  return email && verified ? email : undefined;
}

function groupsOf(claims: Record<string, unknown>, claim: string): string[] | undefined {
  const raw = own(claims, claim);
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === 'string') return [raw];
  return undefined;
}

// Combines ID-token and userinfo claims. The ID token wins; userinfo only
// fills gaps, and its verified email only counts if it is the same address
// as the ID token's (or the ID token has none).
//
// `allowlistValue` is what the allowlist is matched against: the verified
// email for the "email" claim, otherwise the string value of that claim
// (verification flags only exist for email, so none is required).
export function resolveIdentity(
  idClaims: Record<string, unknown>,
  userinfo: Record<string, unknown>,
  groupsClaim: string,
  acceptStringVerified = false,
  allowlistClaim = DEFAULT_ALLOWLIST_CLAIM
): { name?: string; verifiedEmail?: string; allowlistValue?: string; groups: string[] } {
  const idEmail = str(idClaims.email)?.toLowerCase();
  const infoEmail = str(userinfo.email)?.toLowerCase();
  const sameAccount = !idEmail || !infoEmail || idEmail === infoEmail;
  const verifiedEmail =
    verifiedEmailOf(idClaims, acceptStringVerified) ??
    (sameAccount ? verifiedEmailOf(userinfo, acceptStringVerified) : undefined);
  const groups = groupsOf(idClaims, groupsClaim) ?? groupsOf(userinfo, groupsClaim) ?? [];
  const raw = allowlistClaim === 'email' ? verifiedEmail : (str(own(idClaims, allowlistClaim)) ?? str(own(userinfo, allowlistClaim)));
  const matched = raw === undefined ? undefined : allowlistValue(allowlistClaim, raw);
  // The name goes into the session and the audit log, so an email address
  // is only used once verified: an unverified one could name someone else.
  const display = verifiedEmail ?? str(idClaims.preferred_username) ?? str(idClaims.sub);
  return { name: nameFor(allowlistClaim, raw, display), verifiedEmail, allowlistValue: matched, groups };
}

// The session name ties the audit log to the identity the allowlist checked.
// A matched username is the name itself (as sent). With an identifier claim
// (oid, custom) the readable name may be one the user can change, so the
// matched identifier is added to it.
function nameFor(claim: string, matched: string | undefined, display: string | undefined): string | undefined {
  if (claim === 'email' || matched === undefined) return display;
  if (isNameClaim(claim)) return matched;
  return display && display !== matched ? `${display} (${matched})` : matched;
}

// The account authenticated, but isn't on the allowlist.
export class OidcDeniedError extends Error {}

export interface OidcStart {
  url: string;
  state: string;
  nonce: string;
  verifier: string;
}

export class OidcAuth {
  private configPromise: Promise<client.Configuration> | null = null;

  constructor(
    private readonly cfg: OidcConfig,
    private readonly redirectUri: string
  ) {}

  get label(): string {
    return this.cfg.label;
  }

  private config(): Promise<client.Configuration> {
    this.configPromise ??= client
      .discovery(new URL(this.cfg.issuer), this.cfg.clientId, this.cfg.clientSecret)
      .catch((err: unknown) => {
        this.configPromise = null; // retry discovery next time
        throw err;
      });
    return this.configPromise;
  }

  async start(): Promise<OidcStart> {
    const config = await this.config();
    const verifier = client.randomPKCECodeVerifier();
    const state = client.randomState();
    const nonce = client.randomNonce();
    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: this.redirectUri,
      scope: this.cfg.scopes,
      code_challenge: await client.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      state,
      nonce,
    });
    return { url: url.href, state, nonce, verifier };
  }

  // Completes the login; returns the user identity or throws with a reason.
  async finish(callbackUrl: URL, pending: { state: string; nonce: string; verifier: string }): Promise<string> {
    const config = await this.config();
    const tokens = await client.authorizationCodeGrant(config, callbackUrl, {
      pkceCodeVerifier: pending.verifier,
      expectedState: pending.state,
      expectedNonce: pending.nonce,
      idTokenExpected: true,
    });
    const idClaims: Record<string, unknown> = { ...(tokens.claims() ?? {}) };
    const sub = typeof idClaims.sub === 'string' ? idClaims.sub : undefined;
    let userinfo: Record<string, unknown> = {};
    const needsUserinfo =
      !verifiedEmailOf(idClaims, this.cfg.acceptStringEmailVerified) ||
      own(idClaims, this.cfg.groupsClaim) === undefined ||
      idClaims.email === undefined ||
      str(own(idClaims, this.cfg.allowlistClaim)) === undefined;
    if (sub && needsUserinfo) {
      try {
        userinfo = { ...(await client.fetchUserInfo(config, tokens.access_token, sub)) };
      } catch {
        /* userinfo is optional */
      }
    }
    const id = resolveIdentity(idClaims, userinfo, this.cfg.groupsClaim, this.cfg.acceptStringEmailVerified, this.cfg.allowlistClaim);
    if (!this.isAllowed(id.allowlistValue, id.groups)) {
      throw new OidcDeniedError('This account is not allowed to use this app.');
    }
    if (!id.name) throw new Error('The identity provider returned no usable user identity.');
    return id.name;
  }

  // `value`: the allowlist claim's value, as resolveIdentity returns it.
  isAllowed(value: string | undefined, groups: string[]): boolean {
    const { allowedEmails, allowedGroups, allowlistClaim } = this.cfg;
    if (allowedEmails.length === 0 && allowedGroups.length === 0) return true;
    if (value && allowedEmails.some((v) => allowlistValue(allowlistClaim, v) === value)) return true;
    return groups.some((g) => allowedGroups.includes(g));
  }
}
