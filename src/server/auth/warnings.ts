// Settings that are fine at home but risky once strangers can reach the app.
// Shown on the Sign-in page and logged at startup.

import type { AppConfig } from '../config.js';

// What the request for the page tells about the way it came in.
export interface Via {
  forwardedFor: boolean;
  forwardedHttps: boolean;
}

export function exposureWarnings(cfg: AppConfig, via?: Via): string[] {
  const out: string[] = [];
  if (cfg.auth.disabled) {
    out.push('Sign-in is off: everyone who can reach the app can use it. Keep it behind another sign-in layer.');
  }
  if (cfg.trustProxy === true) {
    out.push(
      'TRUST_PROXY=true believes any X-Forwarded-For header, so an attacker can get around the sign-in limit per address. Set it to the address of your reverse proxy.'
    );
  } else if (via?.forwardedFor && cfg.trustProxy === false) {
    out.push(
      'The app is behind a proxy, but TRUST_PROXY is not set. Every visitor then counts as one address, so failed sign-ins by a stranger also block you. Set it to the address of your reverse proxy.'
    );
  }
  if (!cfg.cookieSecure && (via?.forwardedHttps || cfg.baseUrl.startsWith('https://'))) {
    out.push('This page came over HTTPS, but cookies are not limited to HTTPS. Set BASE_URL to the https:// address and leave COOKIE_SECURE unset.');
  }
  return out;
}
