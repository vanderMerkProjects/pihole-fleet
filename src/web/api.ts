import type { InstanceResult, MeResponse } from '../shared/types.js';

let csrfToken = '';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly details?: string[]
  ) {
    super(message);
  }
}

export function setCsrf(token: string | undefined) {
  csrfToken = token ?? '';
}

async function handle<T>(res: Response): Promise<T> {
  if (res.status === 401) {
    window.dispatchEvent(new Event('pf:unauthorized'));
  }
  const text = await res.text();
  const data = text ? (JSON.parse(text) as unknown) : undefined;
  if (!res.ok) {
    const d = (data ?? {}) as { error?: string; issues?: string[]; problems?: string[] };
    throw new ApiError(d.error ?? `HTTP ${res.status}`, res.status, d.issues ?? d.problems);
  }
  return data as T;
}

export async function getJson<T>(path: string): Promise<T> {
  return handle<T>(await fetch(path, { credentials: 'same-origin' }));
}

export async function postJson<T>(path: string, body: unknown): Promise<T> {
  return handle<T>(
    await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify(body),
    })
  );
}

export async function postStream(path: string, body: unknown, onLine: (obj: unknown) => void): Promise<void> {
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify(body),
  });
  if (!res.ok || !res.body) {
    await handle(res);
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const l of lines) if (l.trim()) onLine(JSON.parse(l));
  }
  if (buf.trim()) onLine(JSON.parse(buf));
}

export async function fetchMe(): Promise<MeResponse> {
  const me = await getJson<MeResponse>('/auth/me');
  setCsrf(me.csrfToken);
  return me;
}

export type Results<T = unknown> = { results: InstanceResult<T>[] };
