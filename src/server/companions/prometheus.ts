// A small Prometheus HTTP API client: instant and range queries.

import type { HttpTarget } from './config.js';
import { FetchError, getText } from './http.js';

export interface VectorItem {
  metric: Record<string, string>;
  value: number;
}

export interface MatrixItem {
  metric: Record<string, string>;
  values: [number, number][];
}

interface ApiAnswer {
  status?: string;
  error?: string;
  data?: { resultType?: string; result?: unknown[] };
}

export class Prometheus {
  constructor(
    private readonly target: HttpTarget,
    private readonly timeoutMs: number
  ) {}

  private url(path: string, params: [string, string][]): string {
    const base = this.target.url.endsWith('/') ? this.target.url : `${this.target.url}/`;
    const u = new URL(path, base);
    for (const [k, v] of params) u.searchParams.set(k, v);
    return u.toString();
  }

  private async call(path: string, params: [string, string][]): Promise<unknown[]> {
    const text = await getText(this.url(path, params), this.target, this.timeoutMs);
    const notJson = () =>
      new FetchError('Prometheus did not answer with JSON: check the URL (it is the server, e.g. http://prometheus:9090)');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw notJson();
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw notJson();
    const answer = parsed as ApiAnswer;
    if (answer.status !== 'success') throw new FetchError(`Prometheus refused the query: ${answer.error ?? 'unknown error'}`);
    return Array.isArray(answer.data?.result) ? answer.data.result : [];
  }

  async query(expr: string): Promise<VectorItem[]> {
    const result = await this.call('api/v1/query', [['query', expr]]);
    return result.flatMap((r) => {
      const item = r as { metric?: Record<string, string>; value?: [number, string] };
      const v = Number(item.value?.[1]);
      return Number.isFinite(v) ? [{ metric: item.metric ?? {}, value: v }] : [];
    });
  }

  async queryRange(expr: string, start: number, end: number, step: number): Promise<MatrixItem[]> {
    const result = await this.call('api/v1/query_range', [
      ['query', expr],
      ['start', String(start)],
      ['end', String(end)],
      ['step', String(step)],
    ]);
    return result.map((r) => {
      const item = r as { metric?: Record<string, string>; values?: [number, string][] };
      return {
        metric: item.metric ?? {},
        values: (item.values ?? []).flatMap(([t, v]) => {
          const n = Number(v);
          return Number.isFinite(n) ? [[t, n] as [number, number]] : [];
        }),
      };
    });
  }

  // Whether the server answers queries at all.
  async check(): Promise<void> {
    await this.query('vector(1)');
  }
}
