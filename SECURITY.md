# Security

Pi-hole Fleet holds credentials for your Pi-holes and can change their
configuration, so treat it like the Pi-hole admin interface itself.

## Design

- Pi-hole passwords and API session ids stay on the server; the browser never
  receives them. Secret-bearing settings (password hashes, TOTP secret) are
  redacted in the settings diff and can't be copied between instances.
- Every `/api` request needs a session (local login, OIDC, or a valid
  Cloudflare Access JWT). State-changing requests also need the session's CSRF
  token. Without any sign-in method the app either refuses to start or, with
  `DATA_DIR`, serves only the first-run setup (below). No sign-in at all has to
  be chosen explicitly (`AUTH_DISABLED=true` or on the setup page).
- `/api/v1` takes API tokens only (`Authorization: Bearer pft_…`), never a
  session, so it needs no CSRF token and sets no cookies; `AUTH_DISABLED` doesn't
  open it. A token reaches only the routes its scopes allow, and never the admin
  routes (instances, sign-in, settings pages, tokens). Only a SHA-256 hash of each
  token is stored; the token itself is shown once.
- First-run setup needs a one-time code that is printed in the container log, so
  whoever reaches the port first can't claim the app. Wrong codes are limited to
  10 per 10 minutes for all clients together.
- Settings made in the app (sign-in methods, Pi-hole instances with their
  passwords, backup destinations with their credentials, the session secret)
  are stored in `DATA_DIR/app-settings.json`,
  readable by the owner only. The pages never send secrets back to the browser,
  only whether one is set. Settings from the environment or config file win and
  can't be changed in the app.
- A sign-in change can't leave the app without a way to sign in. Single sign-on
  is switched on only after a successful test sign-in with the new settings, and
  Cloudflare Access only from a request that itself carries a valid Access token
  for them. Changing the password while signed in with it needs the current one.
- A sign-in change signs out the sessions it affects, except your own: all
  sessions of a removed method, other password sessions on a password or
  username change, and other SSO sessions when new SSO settings are switched on.
- Sessions are kept in memory; the cookie (`HttpOnly`, `SameSite=Lax`,
  `Secure` when `BASE_URL` is https) carries only a signed random id. Logging
  out revokes the session immediately, and a restart signs everyone out. A
  Cloudflare Access session is only honoured while Access keeps sending a
  valid JWT.
- Over HTTPS the cookies have the `__Host-` prefix, so another subdomain can't set them.
- Request bodies are only read from signed-in users (and valid tokens), apart
  from small ones for signing in and setup.
- Failed logins are limited per client (an IPv4 address or an IPv6 /64) and fleet-wide. Proxy headers are not
  trusted unless `TRUST_PROXY` is set.
- Every change is logged as a JSON line on stdout (user, action, per-instance
  result). So is every sign-in, and every failed one as `"action":"login.failed"`
  with the client's `ip`, for tools such as fail2ban or CrowdSec.

- Backups are Teleporter archives and contain the Pi-hole password hash. Local backup files
  are written readable by the owner only; set `BACKUP_PASSPHRASE` to encrypt them (AES-256-GCM, scrypt).
  Backup destination credentials stay on the server. Backup names from requests are validated and rebuilt,
  so a request can only address backup objects.

## Facing the internet

The app is built to be reachable from the internet, but it can change your DNS,
so give it as little exposure as you can. A VPN, or a sign-in layer in front of
it, is safer than an open port. If you do expose it:

1. **Use HTTPS**, and set `BASE_URL` to the https address. That also makes the
   cookies HTTPS-only and turns on HSTS. Don't publish the plain HTTP port.
2. **Set `TRUST_PROXY`** to the address or network of your reverse proxy, not to
   `true`. Without it every visitor counts as one address, so a stranger's
   failed sign-ins also block you.
3. **Prefer single sign-on or Cloudflare Access with multi-factor sign-in.** The
   built-in password login has no second factor. If you use it, choose a long,
   unique password (new ones need at least 12 characters). With single sign-on,
   set an allowlist.
4. **Never turn sign-in off** (`AUTH_DISABLED`) unless another layer signs people
   in on every path.
5. **Give API tokens an end date** and only the scopes they need. Block `/api/v1` at
   the proxy if you don't use tokens from outside.

The Sign-in page warns about the settings in this list that it can check.

What remains: a flood of failed sign-ins can use up the fleet-wide limit, which delays
password sign-in for everyone until it stops. Single sign-on isn't affected.

## Recommendations

- Use a dedicated Pi-hole **app password** per instance rather than the main
  admin password. Enable `webserver.api.app_sudo` only if you want to change
  settings from here.
- Put the app behind HTTPS (reverse proxy) and set `BASE_URL` to the https URL.
- Restrict OIDC logins with allowed accounts or groups (Sign-in page, or
  `OIDC_ALLOWED_EMAILS` / `OIDC_ALLOWED_GROUPS`). By default accounts are
  matched on the email, and only on one the provider marks verified. Another
  claim (`OIDC_ALLOWLIST_CLAIM`) is matched as sent, without a verified check,
  so choose one the provider controls and users can't edit, never a
  free-form claim such as `name`. For Microsoft Entra ID use `oid`, the
  immutable object ID, with the tenant-specific issuer. `preferred_username`
  (the user principal name) is set by your Entra admins, but it is not an
  immutable identifier: a renamed account keeps access only if the list is
  updated, and a name freed by a deleted or renamed account can be given to
  someone else, who then matches the old entry. Use it only for a
  single-tenant app whose names you don't reuse, and remove departed users
  from the list.
- The session and audit log name an SSO user by the identity that was
  checked: the verified email, the matched username, or, with `oid` or a
  custom claim, the readable name followed by the matched identifier, since
  the readable name may be one the user can change.
- Keep `DATA_DIR` on a volume that only this container can read.

## Reporting a vulnerability

Please open a private security advisory on GitHub
(Security → Report a vulnerability) rather than a public issue.
