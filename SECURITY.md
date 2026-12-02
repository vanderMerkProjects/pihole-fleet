# Security

Pi-hole Fleet holds credentials for your Pi-holes and can change their
configuration, so treat it like the Pi-hole admin interface itself.

## Design

- Pi-hole passwords and API session ids stay on the server; the browser never
  receives them. Secret-bearing settings (password hashes, TOTP secret) are
  redacted in the settings diff and can't be copied between instances.
- Every `/api` request needs a session (local login, OIDC, or a valid
  Cloudflare Access JWT). State-changing requests also need the session's CSRF
  token. The app refuses to start without an auth method unless
  `AUTH_DISABLED=true` is set explicitly.
- Sessions are kept in memory; the cookie (`HttpOnly`, `SameSite=Lax`,
  `Secure` when `BASE_URL` is https) carries only a signed random id. Logging
  out revokes the session immediately, and a restart signs everyone out. A
  Cloudflare Access session is only honoured while Access keeps sending a
  valid JWT.
- Failed logins are limited per client and fleet-wide. Proxy headers are not
  trusted unless `TRUST_PROXY` is set.
- Every change is logged as a JSON line on stdout (user, action, per-instance
  result).

- Backups are Teleporter archives and contain the Pi-hole password hash and query log. Local backup files
  are written readable by the owner only; set `BACKUP_PASSPHRASE` to encrypt them (AES-256-GCM, scrypt).
  Backup destination credentials stay on the server. Backup names from requests are validated and rebuilt,
  so a request can only address backup objects.

## Recommendations

- Use a dedicated Pi-hole **app password** per instance rather than the main
  admin password. Enable `webserver.api.app_sudo` only if you want to change
  settings from here.
- Put the app behind HTTPS (reverse proxy) and set `BASE_URL` to the https URL.
- Restrict OIDC logins with `OIDC_ALLOWED_EMAILS` / `OIDC_ALLOWED_GROUPS`.

## Reporting a vulnerability

Please open a private security advisory on GitHub
(Security → Report a vulnerability) rather than a public issue.
