// HTTP GETs to companion endpoints and Prometheus: no redirects (a
// credential must not follow one to another host), a time limit, a size
// limit, and errors that say what to check, with credentials taken out.

import { Agent, type Dispatcher, fetch as undiciFetch } from 'undici';
import type { HttpTarget } from './config.js';

export const MAX_BODY_BYTES = 8 * 1024 * 1024;

const dispatchers = new WeakMap<HttpTarget, Dispatcher | undefined>();
function dispatcherFor(t: HttpTarget): Dispatcher | undefined {
  if (!dispatchers.has(t)) dispatchers.set(t, t.insecureTls ? new Agent({ connect: { rejectUnauthorized: false } }) : undefined);
  return dispatchers.get(t);
}

export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) if (s) out = out.split(s).join('…');
  return out;
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

// A readable reason for a failed request.
export function describeError(err: unknown, url: string, timeoutMs: number): string {
  const host = hostOf(url);
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return `No answer from ${host} within ${Math.round(timeoutMs / 1000)} s`;
  const code = e.cause?.code ?? '';
  if (code === 'ECONNREFUSED') return `${host} refused the connection: nothing listens on that port, or a firewall rejects it`;
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET' || code === 'EPIPE') {
    return `${host} closed the connection without answering. Its access list probably doesn't allow this host (for dnsdist: the webserver ACL).`;
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `${host} could not be resolved`;
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return `${host} is not reachable from here`;
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) return `${host} has a TLS certificate this app doesn't trust (set insecureTls to accept it)`;
  return `Request to ${host} failed: ${e.cause?.message ?? e.message ?? String(err)}`;
}

export class FetchError extends Error {}

// GET `url` with the target's headers; returns the body as text.
export async function getText(url: string, target: HttpTarget, timeoutMs: number): Promise<string> {
  const secrets = target.secrets;
  let res: Awaited<ReturnType<typeof undiciFetch>>;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const dispatcher = dispatcherFor(target);
    res = await undiciFetch(url, {
      headers: Object.fromEntries([['accept', 'text/plain, application/json;q=0.9, */*;q=0.5'], ...target.headers]),
      redirect: 'manual',
      signal,
      ...(dispatcher ? { dispatcher } : {}),
    });
  } catch (err) {
    throw new FetchError(redact(describeError(err, url, timeoutMs), secrets));
  }
  const host = hostOf(url);
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => undefined);
    const to = res.headers.get('location');
    throw new FetchError(`${host} redirects${to ? ` to ${redact(to, secrets).slice(0, 200)}` : ''}; use the final URL instead`);
  }
  let body: string;
  try {
    body = await readCapped(res, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof FetchError) throw err;
    throw new FetchError(redact(describeError(err, url, timeoutMs), secrets));
  }
  if (res.status === 401) throw new FetchError(`${host} asks for credentials: set \`auth\` (dnsdist accepts its API key in an X-API-Key header)`);
  if (res.status === 403) throw new FetchError(`${host} refused access (HTTP 403): check the credentials, or whether this host may connect`);
  if (!res.ok) {
    const text = redact(body, secrets).slice(0, 300).trim();
    throw new FetchError(`${host} answered HTTP ${res.status}${text ? ` — ${text}` : ''}`);
  }
  return body;
}

async function readCapped(res: Awaited<ReturnType<typeof undiciFetch>>, max: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new FetchError(`The answer is larger than ${Math.round(max / 1024 / 1024)} MB`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
