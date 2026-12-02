import { useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { MeResponse } from '../../shared/types.js';
import { postJson } from '../api';
import { ErrorBox, useBusy } from '../components';

export function Login({ me, onLoggedIn }: { me: MeResponse; onLoggedIn: () => void }) {
  const [params] = useSearchParams();
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const { busy, error, run } = useBusy();
  const ssoError = params.get('error');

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
          <img src="/favicon.svg" alt="" width={30} height={30} />
          <span>Pi-hole Fleet</span>
        </div>
        {ssoError && <div className="error-box">{ssoError}</div>}
        {me.methods.oidc && (
          <a className="button primary block" href="/auth/oidc/login">
            {me.methods.oidc.label}
          </a>
        )}
        {me.methods.oidc && me.methods.local && <div className="or">or</div>}
        {me.methods.local && (
          <form onSubmit={(e) => void submit(e)}>
            <label>
              Username
              <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required />
            </label>
            <label>
              Password
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                required
              />
            </label>
            <ErrorBox error={error} />
            <button className="primary block" disabled={busy}>
              {busy ? 'Signing in…' : 'Sign in'}
            </button>
          </form>
        )}
        {nothing && me.methods.cfAccess && (
          <p className="muted">This app is protected by Cloudflare Access. Open it through your Access-protected hostname.</p>
        )}
      </div>
    </div>
  );
}
