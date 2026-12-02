// Cloudflare Access: verifies the Cf-Access-Jwt-Assertion header that Access
// adds to every request it lets through, against the team's signing keys.

import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from 'jose';

export class CfAccessVerifier {
  private readonly jwks: JWTVerifyGetKey;
  private readonly issuer: string;

  constructor(
    teamDomain: string,
    private readonly aud: string,
    // Injectable key set for tests; defaults to the team's published certs.
    jwks?: JWTVerifyGetKey
  ) {
    this.issuer = `https://${teamDomain}`;
    this.jwks = jwks ?? createRemoteJWKSet(new URL(`${this.issuer}/cdn-cgi/access/certs`));
  }

  // Returns the user identity (email, or the service token's common name),
  // or null when the header is missing or invalid.
  async verify(token: string | undefined): Promise<string | null> {
    if (!token) return null;
    try {
      const { payload } = await jwtVerify(token, this.jwks, {
        issuer: this.issuer,
        audience: this.aud,
      });
      const id = payload.email ?? payload.common_name ?? payload.sub;
      return typeof id === 'string' && id ? id : null;
    } catch {
      return null;
    }
  }
}
