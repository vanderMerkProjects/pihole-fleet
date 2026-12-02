// Generic OpenID Connect login (authorization code + PKCE). Works with
// Authentik, Authelia, Keycloak, Google, Entra ID, …

import * as client from 'openid-client';
import type { OidcConfig } from '../config.js';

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
    let claims: Record<string, unknown> = { ...(tokens.claims() ?? {}) };
    const sub = typeof claims.sub === 'string' ? claims.sub : undefined;
    if (sub && (claims.email === undefined || claims.email_verified === undefined || claims[this.cfg.groupsClaim] === undefined)) {
      try {
        const info = await client.fetchUserInfo(config, tokens.access_token, sub);
        claims = { ...info, ...claims };
      } catch {
        /* userinfo is optional */
      }
    }
    const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : undefined;
    // Only a verified address may satisfy the email allowlist: some providers
    // let users set an unverified email.
    const verifiedEmail = claims.email_verified === true || claims.email_verified === 'true' ? email : undefined;
    const rawGroups = claims[this.cfg.groupsClaim];
    const groups = Array.isArray(rawGroups) ? rawGroups.map(String) : typeof rawGroups === 'string' ? [rawGroups] : [];
    if (!this.isAllowed(verifiedEmail, groups)) {
      throw new OidcDeniedError('This account is not allowed to use this app.');
    }
    const name = email ?? (typeof claims.preferred_username === 'string' ? claims.preferred_username : sub);
    if (!name) throw new Error('The identity provider returned no usable user identity.');
    return name;
  }

  isAllowed(email: string | undefined, groups: string[]): boolean {
    const { allowedEmails, allowedGroups } = this.cfg;
    if (allowedEmails.length === 0 && allowedGroups.length === 0) return true;
    if (email && allowedEmails.includes(email)) return true;
    return groups.some((g) => allowedGroups.includes(g));
  }
}
