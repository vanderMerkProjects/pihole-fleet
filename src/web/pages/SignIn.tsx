import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { MIN_PASSWORD } from '../../shared/auth.js';
import type { AuthSettingsView, MeResponse, OidcInput, OidcSettingsView, SettingSource } from '../../shared/types.js';
import { getJson, postJson, sendJson } from '../api';
import { ErrorBox, useBusy } from '../components';

const TEST_RESULTS = new Map([
  ['ok', { ok: true, text: 'The test sign-in worked: single sign-on is now switched on.' }],
  [
    'denied',
    {
      ok: false,
      text: 'The test account is not on the allowlist, so single sign-on stays off. Check the allowed accounts, the claim they are matched on, and the groups.',
    },
  ],
  ['failed', { ok: false, text: 'The test sign-in failed, so single sign-on stays off. The container log has the details.' }],
  ['changed', { ok: false, text: 'The SSO settings changed during the test sign-in. Test again.' }],
]);

// Sign-in methods stored by the app. Settings that come from the environment
// or config file are shown read-only: they win over the stored ones.
export function SignIn({ me, onChanged }: { me: MeResponse; onChanged: () => Promise<void> }) {
  const [view, setView] = useState<AuthSettingsView | null>(null);
  const { error, run } = useBusy();
  const load = useCallback(async () => {
    const v = await run(() => getJson<AuthSettingsView>('/api/admin/auth'));
    if (v) setView(v);
  }, [run]);
  useEffect(() => {
    void load();
  }, [load]);

  // After a change: reload this page's view and the session (methods, token).
  const changed = useCallback(async () => {
    await onChanged();
    await load();
  }, [onChanged, load]);

  return (
    <>
      <header className="page-head">
        <h1>Sign-in</h1>
      </header>
      <ErrorBox error={error} />
      {view && (
        <>
          {view.warnings.length > 0 && (
            <div className="note warn">
              {view.warnings.map((w) => (
                <p key={w}>{w}</p>
              ))}
            </div>
          )}
          <LocalSection view={view} me={me} onChanged={changed} />
          <OidcSection view={view} onChanged={changed} />
          <CfAccessSection view={view} onChanged={changed} />
          <NoLoginSection view={view} onChanged={changed} />
        </>
      )}
    </>
  );
}

function State({ source, on }: { source: SettingSource; on?: boolean }) {
  if (source === 'env') return <span className="tag">set by environment</span>;
  if (source === 'app' || on) return <span className="tag allow">on</span>;
  return <span className="tag">off</span>;
}

function Section({ title, state, children }: { title: string; state: ReactNode; children: ReactNode }) {
  return (
    <section className="card">
      <div className="row between">
        <h2>{title}</h2>
        {state}
      </div>
      {children}
    </section>
  );
}

const ENV_NOTE = 'This is set in the environment or config file, which wins over settings made here. Change it there.';

function LocalSection({ view, me, onChanged }: { view: AuthSettingsView; me: MeResponse; onChanged: () => Promise<void> }) {
  const { source, username: current } = view.local;
  const [username, setUsername] = useState(current ?? 'admin');
  const [password, setPassword] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const { busy, error, run } = useBusy();
  const [saved, setSaved] = useState(false);
  // Changing the password while signed in with it needs the current one.
  const needsCurrent = source === 'app' && me.method === 'local' && password !== '';

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setSaved(false);
    const body = { username, ...(password ? { password } : {}), ...(needsCurrent ? { currentPassword } : {}) };
    const ok = await run(() => sendJson('PUT', '/api/admin/auth/local', body));
    if (!ok) return;
    setPassword('');
    setCurrentPassword('');
    setSaved(true);
    await onChanged();
  };
  const remove = async () => {
    if (!window.confirm('Remove the password login?')) return;
    if (await run(() => sendJson('DELETE', '/api/admin/auth/local'))) await onChanged();
  };

  return (
    <Section title="Password" state={<State source={source} />}>
      {source === 'env' ? (
        <p className="muted small">
          Username <b>{current}</b>. {ENV_NOTE}
        </p>
      ) : (
        <form className="form" onSubmit={(e) => void save(e)}>
          <label>
            Username
            <input value={username} onChange={(e) => { setUsername(e.target.value); }} autoComplete="username" required />
          </label>
          <label>
            {source === 'app' ? 'New password (leave empty to keep it)' : `Password (at least ${String(MIN_PASSWORD)} characters)`}
            <input
              type="password"
              value={password}
              onChange={(e) => { setPassword(e.target.value); }}
              autoComplete="new-password"
              minLength={MIN_PASSWORD}
              required={source !== 'app'}
            />
          </label>
          {needsCurrent && (
            <label>
              Current password
              <input
                type="password"
                value={currentPassword}
                onChange={(e) => { setCurrentPassword(e.target.value); }}
                autoComplete="current-password"
                required
              />
            </label>
          )}
          {view.noLogin.source === 'app' && (
            <div className="note small">Saving a password switches sign-in back on: you will sign in with it next.</div>
          )}
          <ErrorBox error={error} />
          {saved && <p className="small">Saved.</p>}
          <div className="row gap end">
            {source === 'app' && (
              <button type="button" className="danger" disabled={busy} onClick={() => void remove()}>
                Remove
              </button>
            )}
            <button type="submit" className="primary" disabled={busy}>
              Save
            </button>
          </div>
        </form>
      )}
    </Section>
  );
}

// Claims offered for the allowlist; anything else is entered as a custom claim.
const CLAIMS = [
  { value: 'email', label: 'email (verified only)' },
  { value: 'preferred_username', label: 'preferred_username' },
  { value: 'upn', label: 'upn' },
  { value: 'oid', label: 'oid' },
];
const isKnownClaim = (claim: string) => CLAIMS.some((c) => c.value === claim);

// Microsoft Entra ID (global and national clouds) sends no email_verified.
function isEntraIssuer(issuer: string): boolean {
  try {
    return /(^|\.)microsoftonline\.(com|us|cn)$/.test(new URL(issuer).hostname);
  } catch {
    return false;
  }
}

const lines = (text: string) =>
  text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);

function oidcForm(s: OidcSettingsView | null): Omit<OidcInput, 'clientSecret' | 'allowedEmails' | 'allowedGroups'> & {
  clientSecret: string;
  allowedEmails: string;
  allowedGroups: string;
} {
  return {
    issuer: s?.issuer ?? '',
    clientId: s?.clientId ?? '',
    clientSecret: '',
    scopes: s?.scopes ?? 'openid profile email',
    label: s?.label ?? 'Sign in with SSO',
    allowedEmails: (s?.allowedEmails ?? []).join('\n'),
    allowedGroups: (s?.allowedGroups ?? []).join('\n'),
    groupsClaim: s?.groupsClaim ?? 'groups',
    acceptStringEmailVerified: s?.acceptStringEmailVerified ?? false,
    allowlistClaim: s?.allowlistClaim ?? 'email',
    allowEveryone: Boolean(s && s.allowedEmails.length === 0 && s.allowedGroups.length === 0),
  };
}

function OidcSection({ view, onChanged }: { view: AuthSettingsView; onChanged: () => Promise<void> }) {
  const { source, settings, pending } = view.oidc;
  const [params, setParams] = useSearchParams();
  const result = TEST_RESULTS.get(params.get('oidc') ?? '');
  const [form, setForm] = useState(() => oidcForm(pending ?? settings));
  // A custom claim is typed in, so it stays custom even when it spells a known one.
  const [customClaim, setCustomClaim] = useState(() => !isKnownClaim(form.allowlistClaim));
  const { busy, error, run } = useBusy();
  const secretSet = (pending ?? settings)?.clientSecretSet ?? false;
  const listsEmpty = lines(form.allowedEmails).length === 0 && lines(form.allowedGroups).length === 0;
  const claim = form.allowlistClaim.trim();
  const entraEmail = claim === 'email' && lines(form.allowedEmails).length > 0 && isEntraIssuer(form.issuer);
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
  };
  const reset = (s: OidcSettingsView | null) => {
    const f = oidcForm(s);
    setForm(f);
    setCustomClaim(!isKnownClaim(f.allowlistClaim));
  };
  const chooseClaim = (value: string) => {
    setCustomClaim(value === '');
    set('allowlistClaim', value);
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const body: OidcInput = {
      ...form,
      allowlistClaim: claim,
      clientSecret: form.clientSecret || undefined,
      allowedEmails: lines(form.allowedEmails),
      allowedGroups: lines(form.allowedGroups),
      allowEveryone: listsEmpty && form.allowEveryone,
    };
    if (await run(() => sendJson('PUT', '/api/admin/auth/oidc', body))) {
      set('clientSecret', '');
      await onChanged();
    }
  };
  const test = async () => {
    const r = await run(() => postJson<{ url: string }>('/auth/oidc/test', {}));
    if (r) window.location.assign(r.url);
  };
  const discard = async () => {
    if (await run(() => sendJson('DELETE', '/api/admin/auth/oidc/pending'))) {
      reset(settings);
      await onChanged();
    }
  };
  const remove = async () => {
    if (!window.confirm('Switch off single sign-on and remove its settings?')) return;
    if (await run(() => sendJson('DELETE', '/api/admin/auth/oidc'))) {
      reset(null);
      await onChanged();
    }
  };
  const dismiss = () => {
    params.delete('oidc');
    setParams(params, { replace: true });
  };

  return (
    <Section title="Single sign-on (OIDC)" state={<State source={source} />}>
      {result && (
        <div className={result.ok ? 'results ok' : 'error-box'} role="status">
          <div className="row between">
            <span>{result.text}</span>
            <button type="button" className="link" onClick={dismiss} aria-label="Dismiss">
              ✕
            </button>
          </div>
        </div>
      )}
      {source === 'env' ? (
        <p className="muted small">
          {settings?.label} via {settings?.issuer}. {ENV_NOTE}
        </p>
      ) : (
        <form className="form" onSubmit={(e) => void save(e)}>
          <label>
            Redirect URI to register at the identity provider
            <input className="mono" value={view.redirectUri} readOnly onFocus={(e) => { e.target.select(); }} />
          </label>
          {view.baseUrlIsDefault && (
            <div className="note small">
              BASE_URL is not set, so this points at localhost. Set BASE_URL to the address you open this app at.
            </div>
          )}
          <label>
            Issuer URL
            <input type="url" value={form.issuer} onChange={(e) => { set('issuer', e.target.value); }} placeholder="https://login.example.com/application/o/fleet/" required />
          </label>
          <div className="grid-2">
            <label>
              Client ID
              <input value={form.clientId} onChange={(e) => { set('clientId', e.target.value); }} required />
            </label>
            <label>
              Client secret
              <input
                type="password"
                value={form.clientSecret}
                onChange={(e) => { set('clientSecret', e.target.value); }}
                placeholder={secretSet ? 'unchanged' : ''}
                autoComplete="off"
                required={!secretSet}
              />
            </label>
            <label>
              Button label
              <input value={form.label} onChange={(e) => { set('label', e.target.value); }} required />
            </label>
            <label>
              Scopes
              <input value={form.scopes} onChange={(e) => { set('scopes', e.target.value); }} required />
            </label>
            <label>
              Match allowed accounts on
              <select value={customClaim ? '' : form.allowlistClaim} onChange={(e) => { chooseClaim(e.target.value); }}>
                {CLAIMS.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
                <option value="">another claim…</option>
              </select>
            </label>
            {customClaim ? (
              <label>
                Claim name
                <input className="mono" value={form.allowlistClaim} onChange={(e) => { set('allowlistClaim', e.target.value); }} required />
              </label>
            ) : (
              <span />
            )}
            <label>
              {claim === 'email' ? 'Allowed emails' : `Allowed ${claim || 'claim'} values`} (one per line)
              <textarea rows={3} value={form.allowedEmails} onChange={(e) => { set('allowedEmails', e.target.value); }} />
            </label>
            <label>
              Allowed groups (one per line)
              <textarea rows={3} value={form.allowedGroups} onChange={(e) => { set('allowedGroups', e.target.value); }} />
            </label>
            <label>
              Groups claim
              <input value={form.groupsClaim} onChange={(e) => { set('groupsClaim', e.target.value); }} required />
            </label>
          </div>
          <p className="muted small">
            Only an email the provider marks verified matches. Other claims match as the provider sends them:
            preferred_username and upn ignoring case, oid and custom claims exactly. For Microsoft Entra ID use oid,
            the account&apos;s immutable object ID, with the tenant-specific issuer URL so only accounts of your tenant
            sign in. preferred_username is easier to read but can be renamed and given to another account, which then
            matches the old entry: use it only for a single-tenant app whose names you don&apos;t reuse. Entra never
            marks emails verified, so don&apos;t rely on email there.
          </p>
          {entraEmail && (
            <div className="note small">
              This looks like Microsoft Entra ID, which never marks emails verified: with email, nobody on the list can sign
              in. Choose oid, the account&apos;s immutable object ID.
            </div>
          )}
          <label className="inline">
            <input
              type="checkbox"
              checked={form.acceptStringEmailVerified}
              onChange={(e) => { set('acceptStringEmailVerified', e.target.checked); }}
            />{' '}
            Accept email_verified sent as the text &quot;true&quot;
          </label>
          {listsEmpty && (
            <label className="inline">
              <input type="checkbox" checked={form.allowEveryone} onChange={(e) => { set('allowEveryone', e.target.checked); }} /> Allow
              everyone the identity provider signs in
            </label>
          )}
          {pending && (
            <div className="note small">
              These settings are saved but not switched on yet. Test the sign-in: when it works, single sign-on is switched
              on{settings ? ' with these settings' : ''}.
            </div>
          )}
          <ErrorBox error={error} />
          <div className="row gap end">
            {source === 'app' && (
              <button type="button" className="danger" disabled={busy} onClick={() => void remove()}>
                Remove
              </button>
            )}
            {pending && (
              <>
                <button type="button" disabled={busy} onClick={() => void discard()}>
                  Discard changes
                </button>
                <button type="button" className="primary" disabled={busy} onClick={() => void test()}>
                  Test sign-in
                </button>
              </>
            )}
            <button type="submit" className={pending ? '' : 'primary'} disabled={busy}>
              Save
            </button>
          </div>
        </form>
      )}
    </Section>
  );
}

function CfAccessSection({ view, onChanged }: { view: AuthSettingsView; onChanged: () => Promise<void> }) {
  const { source, teamDomain: team, aud: currentAud, viaAccessNow } = view.cfAccess;
  const [teamDomain, setTeamDomain] = useState(team ?? '');
  const [aud, setAud] = useState(currentAud ?? '');
  const { busy, error, run } = useBusy();

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (await run(() => sendJson('PUT', '/api/admin/auth/cfaccess', { teamDomain, aud }))) await onChanged();
  };
  const remove = async () => {
    if (!window.confirm('Stop accepting Cloudflare Access sign-ins?')) return;
    if (await run(() => sendJson('DELETE', '/api/admin/auth/cfaccess'))) await onChanged();
  };

  return (
    <Section title="Cloudflare Access" state={<State source={source} />}>
      {source !== null && (
        <p className="small">
          {viaAccessNow ? 'This page was opened through Cloudflare Access.' : 'This page was not opened through Cloudflare Access.'}
        </p>
      )}
      {source === 'env' ? (
        <p className="muted small">
          Team {team}. {ENV_NOTE}
        </p>
      ) : (
        <form className="form" onSubmit={(e) => void save(e)}>
          <p className="muted small">
            Open this page through your Access-protected hostname before saving: the app only switches Access on when this
            request carries a valid Access token for these settings.
          </p>
          <div className="grid-2">
            <label>
              Team domain
              <input value={teamDomain} onChange={(e) => { setTeamDomain(e.target.value); }} placeholder="myteam.cloudflareaccess.com" required />
            </label>
            <label>
              Application audience (AUD) tag
              <input className="mono" value={aud} onChange={(e) => { setAud(e.target.value); }} required />
            </label>
          </div>
          <ErrorBox error={error} />
          <div className="row gap end">
            {source === 'app' && (
              <button type="button" className="danger" disabled={busy} onClick={() => void remove()}>
                Remove
              </button>
            )}
            <button type="submit" className="primary" disabled={busy}>
              Save
            </button>
          </div>
        </form>
      )}
    </Section>
  );
}

function NoLoginSection({ view, onChanged }: { view: AuthSettingsView; onChanged: () => Promise<void> }) {
  const { source } = view.noLogin;
  const { busy, error, run } = useBusy();
  const envMethod = view.local.source === 'env' || view.oidc.source === 'env' || view.cfAccess.source === 'env';

  const switchOff = async () => {
    if (
      !window.confirm(
        'Switch off sign-in? The password, single sign-on and Cloudflare Access settings are removed, and anyone who can reach this app can change your Pi-holes.'
      )
    )
      return;
    if (await run(() => sendJson('PUT', '/api/admin/auth/nologin', { enabled: true }))) await onChanged();
  };

  return (
    <Section title="Without signing in" state={<State source={source} />}>
      {source === 'env' && <p className="muted small">Sign-in is switched off with AUTH_DISABLED. {ENV_NOTE}</p>}
      {source === 'app' && (
        <p className="small">Sign-in is off: anyone who can reach this app can use it. Save a password above to switch it back on.</p>
      )}
      {source === null && (
        <>
          <p className="muted small">
            Only when the app is behind another sign-in layer, such as a reverse proxy with its own login. This removes the
            sign-in methods above.
          </p>
          <ErrorBox error={error} />
          <div className="row gap end">
            <button type="button" className="danger" disabled={busy || envMethod} onClick={() => void switchOff()}>
              Switch off sign-in
            </button>
          </div>
          {envMethod && <p className="muted small">Not available while a sign-in method is set in the environment.</p>}
        </>
      )}
    </Section>
  );
}
