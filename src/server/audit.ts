// Write actions are logged as JSON lines to stdout and kept in a small
// in-memory ring buffer for the UI.

import type { AuditEntry, InstanceResult } from '../shared/types.js';

export class AuditLog {
  private readonly entries: AuditEntry[] = [];
  private nextId = 1;
  constructor(private readonly max = 200) {}

  record(user: string, action: string, detail: string, results: InstanceResult[]): void {
    const entry: AuditEntry = {
      id: this.nextId++,
      time: new Date().toISOString(),
      user,
      action,
      detail,
      results: results.map((r) => (r.ok ? { instance: r.instance, ok: true } : { instance: r.instance, ok: false, error: r.error })),
    };
    this.entries.unshift(entry);
    if (this.entries.length > this.max) this.entries.length = this.max;
    console.log(JSON.stringify({ audit: true, ...entry }));
  }

  list(): AuditEntry[] {
    return this.entries;
  }
}
