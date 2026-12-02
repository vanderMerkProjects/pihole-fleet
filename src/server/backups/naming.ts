import { createHash, randomBytes } from 'node:crypto';

// Backup object names: `<instance-slug>/<YYYYMMDDTHHMMSSmmmZ>-<id>__<reason>.zip[.enc]`
// (below the destination's own prefix). The time has millisecond precision,
// so retention can tell which of two close backups is newer, and the id is
// random per attempt, so two backups never overwrite each other. Names from
// earlier versions (whole seconds, no id) are still recognized. Names coming from clients are parsed
// with this exact pattern and rebuilt from the parsed parts, so a request can
// only ever address a backup object, never an arbitrary path or key.

export type BackupReason = 'manual' | 'scheduled' | `pre-sync-${string}`;

export interface BackupName {
  instanceSlug: string;
  time: Date;
  reason: BackupReason;
  encrypted: boolean;
  // Per-attempt id (8 hex characters); absent in names from earlier versions.
  id?: string;
  // Name from an earlier version, whose time has whole seconds only.
  wholeSeconds?: boolean;
}

const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ID = /^[0-9a-f]{8}$/;
const NAME = /^([a-z0-9][a-z0-9._-]{0,63})\/(\d{8}T\d{6})(\d{3}|)Z(-[0-9a-f]{8}|)__(manual|scheduled|pre-sync-[a-z0-9][a-z0-9-]{0,62})\.zip(\.enc)?$/;

// Instance name → folder name (lowercase, safe characters only). A name that
// already is a valid slug is used as is; any other name gets a short hash of
// the exact name appended, so names that only differ in case, spacing or
// punctuation ("Pi Hole", "pi-hole") never share a folder.
export function instanceSlug(name: string): string {
  if (SLUG.test(name)) return name;
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 56)
    .replace(/[._-]+$/, '');
  const hash = createHash('sha256').update(name).digest('hex').slice(0, 6);
  return `${base || 'instance'}-${hash}`;
}

// Millisecond stamps for new names; `whole` keeps the seconds-only form of
// names from earlier versions when they are rebuilt.
function stamp(d: Date, whole: boolean): string {
  const s = d.toISOString().replace(/[-:]/g, '');
  return whole ? s.replace(/\.\d{3}Z$/, 'Z') : s.replace('.', '');
}

function parseStamp(s: string, ms: string): Date {
  const iso = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}.${ms || '000'}Z`;
  return new Date(iso);
}

// A fresh per-attempt id for buildName.
export function newBackupId(): string {
  return randomBytes(4).toString('hex');
}

export function buildName(n: BackupName): string {
  if (!SLUG.test(n.instanceSlug)) throw new Error('Invalid instance slug');
  if (n.id !== undefined && !ID.test(n.id)) throw new Error('Invalid backup id');
  const id = n.id === undefined ? '' : `-${n.id}`;
  return `${n.instanceSlug}/${stamp(n.time, n.wholeSeconds === true)}${id}__${n.reason}.zip${n.encrypted ? '.enc' : ''}`;
}

export function parseName(key: string): BackupName | null {
  const m = NAME.exec(key);
  if (!m) return null;
  const [, slug = '', ts = '', ms = '', dashId = '', reason = '', enc] = m;
  const id = dashId.slice(1);
  const time = parseStamp(ts, ms);
  if (Number.isNaN(time.getTime())) return null;
  return {
    instanceSlug: slug,
    time,
    reason: reason as BackupReason,
    encrypted: Boolean(enc),
    ...(id ? { id } : {}),
    ...(ms ? {} : { wholeSeconds: true }),
  };
}

// Validates a client-supplied name and returns the canonical form.
export function canonicalName(key: string): string | null {
  const parsed = parseName(key);
  return parsed ? buildName(parsed) : null;
}

export function reasonClass(reason: BackupReason): 'pre-sync' | 'regular' {
  return reason.startsWith('pre-sync-') ? 'pre-sync' : 'regular';
}
