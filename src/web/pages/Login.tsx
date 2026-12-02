import { useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { MeResponse } from '../../shared/types.js';
import { postJson } from '../api';
import { ErrorBox, Logo, useBusy } from '../components';

const SSO_ERRORS = new Map([
  ['expired', 'Sign-in expired, please try again.'],
  ['denied', 'This account is not allowed to use this app.'],
  ['failed', 'Single sign-on failed. Please try again or contact the administrator.'],
]);

export function Login({ me, onLoggedIn }: { me: MeResponse; onLoggedIn: () => void }) {
  const [params] = useSearchParams();
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const { busy, error, run } = useBusy();
  const ssoError = SSO_ERRORS.get(params.get('error') ?? '') ?? null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(() => postJson('/auth/login', { username, password }));
    if (ok) onLoggedIn();
  };

  const nothing = !me.methods.local && !me.methods.oidc;

  return (
    <div className="login-wrap">
      <div className="login card">
        <div className="brand">
          <Logo size={30} />
          <span>Pi-hole Fleet</span>
        </div>
        {ssoError && <div className="error-box">{ssoError}</div>}
        {me.methods.local && (
          <form onSubmit={(e) => void submit(e)}>
            <label>
              Username
              <input value={username} onChange={(e) => { setUsername(e.target.value); }} autoComplete="username" required />
            </label>
            <label>
              Password
              <input
                type="password"
                value={password}
                onChange={(e) => { setPassword(e.target.value); }}
                autoComplete="current-password"
                required
              />
            </label>
            <ErrorBox error={error} />
            <button type="submit" className="primary block" disabled={busy}>
              {busy ? 'Signing in…' : 'Sign in'}
            </button>
          </form>
        )}
        {me.methods.oidc && me.methods.local && <div className="or">or</div>}
        {me.methods.oidc && (
          // Below the password form, so it is the secondary choice there.
          <a className={me.methods.local ? 'button block' : 'button primary block'} href="/auth/oidc/login">
            {me.methods.oidc.label}
          </a>
        )}
        {nothing && me.methods.cfAccess && (
          <p className="muted">This app is protected by Cloudflare Access. Open it through your Access-protected hostname.</p>
        )}
      </div>
    </div>
  );
}
