import { useState, type FormEvent } from 'react';
import { MIN_PASSWORD } from '../../shared/auth.js';
import type { SetupInput } from '../../shared/types.js';
import { postJson } from '../api';
import { ErrorBox, Logo, useBusy } from '../components';

// First run: nothing is configured yet. The setup code is printed in the
// container log, so only someone with access to the host can claim the app.
export function Setup({ onDone }: { onDone: () => void }) {
  const [code, setCode] = useState('');
  const [mode, setMode] = useState<SetupInput['mode']>('password');
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const { busy, error, setError, run } = useBusy();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (mode === 'password' && password !== repeat) {
      setError(new Error('The passwords are not the same'));
      return;
    }
    if (mode === 'none' && !window.confirm('Use the app without signing in? Anyone who can reach it can change your Pi-holes.')) return;
    const body: SetupInput = mode === 'password' ? { code, mode, username, password } : { code, mode };
    const ok = await run(() => postJson('/setup', body));
    if (ok) onDone();
  };

  return (
    <div className="login-wrap">
      <form className="login card form" onSubmit={(e) => void submit(e)}>
        <div className="brand">
          <Logo size={30} />
          <span>Pi-hole Fleet setup</span>
        </div>
        <label>
          Setup code
          <input
            value={code}
            onChange={(e) => { setCode(e.target.value); }}
            placeholder="XXXX-XXXX-XXXX"
            autoComplete="one-time-code"
            spellCheck={false}
            required
          />
        </label>
        <p className="muted small">The code is printed in the container log when the app starts.</p>
        <fieldset className="group">
          <legend>How do you sign in?</legend>
          <label className="inline">
            <input type="radio" name="mode" checked={mode === 'password'} onChange={() => { setMode('password'); }} /> With a password
          </label>
          <label className="inline">
            <input type="radio" name="mode" checked={mode === 'none'} onChange={() => { setMode('none'); }} /> Without signing in
          </label>
        </fieldset>
        {mode === 'password' ? (
          <>
            <label>
              Username
              <input value={username} onChange={(e) => { setUsername(e.target.value); }} autoComplete="username" required />
            </label>
            <label>
              Password (at least {MIN_PASSWORD} characters)
              <input
                type="password"
                value={password}
                onChange={(e) => { setPassword(e.target.value); }}
                autoComplete="new-password"
                minLength={MIN_PASSWORD}
                required
              />
            </label>
            <label>
              Repeat password
              <input
                type="password"
                value={repeat}
                onChange={(e) => { setRepeat(e.target.value); }}
                autoComplete="new-password"
                required
              />
            </label>
            <p className="muted small">Single sign-on and Cloudflare Access can be added on the Sign-in page afterwards.</p>
          </>
        ) : (
          <div className="note small">
            Only when the app is behind another sign-in layer, such as Cloudflare Access or a reverse proxy with its own
            login. You can set a password later on the Sign-in page.
          </div>
        )}
        <ErrorBox error={error} />
        <button type="submit" className="primary block" disabled={busy}>
          {busy ? 'Saving…' : 'Finish setup'}
        </button>
      </form>
    </div>
  );
}
