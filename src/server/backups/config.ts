// Backup configuration from the YAML file (`backups:`) and environment
// shortcuts for simple setups, plus the Backup settings page (stored in
// app-settings.json; the environment wins). Credentials can be inline, files (…File) or
// *_FILE environment variables.
//
// YAML:
//   backups:
//     destinations:
//       - { id: nas, type: local, path: /backups }
//       - { id: offsite, type: s3, endpoint: https://…, region: eu-central-1,
//           bucket: my-bucket, prefix: pihole-fleet, accessKeyId: …,
//           secretAccessKeyFile: /run/secrets/s3, forcePathStyle: true }
//       - { id: cloud, type: webdav, url: https://…/remote.php/dav/files/me/pihole,
//           username: me, passwordFile: /run/secrets/webdav }
//     schedule: { type: cron, expression: "0 3 * * *", timezone: Europe/Amsterdam }
//     instances: []                      # default: all
//     retention: { keepLast: 30, keepDays: 90, keepPreSync: 10 }
//     encryption: { passphraseFile: /run/secrets/backup-passphrase }

import { z } from 'zod';
import { own } from '../../shared/safe.js';
import type { SyncSchedule } from '../../shared/types.js';
import { secretEnv, secretValue } from '../secrets.js';
import type { S3Options, WebDavOptions } from './destinations.js';
import { MAX_INTERVAL_MINUTES, validateCron } from '../schedule.js';

export type DestinationConfig =
  | { id: string; type: 'local'; path: string }
  | ({ id: string; type: 's3' } & S3Options)
  | ({ id: string; type: 'webdav' } & WebDavOptions);

export interface Retention {
  keepLast: number;
  keepDays?: number;
  keepPreSync: number;
}

// Where a backup setting comes from: the environment or config file, the
// app's stored settings (Backup settings page), or the built-in default.
export type BackupSource = 'env' | 'app' | 'default';

export interface BackupSources {
  destinations: Map<string, BackupSource>;
  schedule: BackupSource;
  instances: BackupSource;
  retention: Record<keyof Retention, BackupSource>;
}

export interface BackupsConfig {
  destinations: DestinationConfig[];
  schedule: SyncSchedule;
  instances: string[];
  retention: Retention;
  passphrase: string | null;
  errors: string[];
  sources: BackupSources;
}

// What the environment and config file set, before stored settings and
// defaults are applied. Settings they leave out are undefined.
export interface BackupsBase {
  destinations: DestinationConfig[];
  // DATA_DIR/backups, used when the environment and config file name no
  // destination. Decided from them alone, so adding a destination in the app
  // never hides the backups already stored here.
  defaultLocal: DestinationConfig | null;
  schedule?: SyncSchedule;
  instances?: string[];
  retention: Partial<Retention>;
  passphrase: string | null;
  errors: string[];
}

export const DEFAULT_RETENTION: Readonly<Retention> = { keepLast: 30, keepPreSync: 10 };

export const destinationIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'id: lowercase letters, digits and dashes');
const id = destinationIdSchema;

const destinationSchema = z.discriminatedUnion('type', [
  z.object({ id, type: z.literal('local'), path: z.string().min(1) }),
  z.object({
    id,
    type: z.literal('s3'),
    endpoint: z.string().url().optional(),
    region: z.string().min(1).default('us-east-1'),
    bucket: z.string().min(1),
    prefix: z.string().default(''),
    accessKeyId: z.string().optional(),
    accessKeyIdFile: z.string().optional(),
    secretAccessKey: z.string().optional(),
    secretAccessKeyFile: z.string().optional(),
    forcePathStyle: z.boolean().optional(),
    insecureTls: z.boolean().default(false),
  }),
  z.object({
    id,
    type: z.literal('webdav'),
    url: z.string().url(),
    username: z.string().optional(),
    password: z.string().optional(),
    passwordFile: z.string().optional(),
    insecureTls: z.boolean().default(false),
  }),
]);

export const scheduleSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('manual') }),
  // At most 35791 minutes (~24.8 days): longer delays overflow Node's
  // timers, which would then fire immediately and keep firing.
  z.object({ type: z.literal('interval'), minutes: z.number().int().min(5).max(MAX_INTERVAL_MINUTES) }),
  z.object({ type: z.literal('cron'), expression: z.string().min(9), timezone: z.string().optional() }),
]);

const retentionSchema = z.object({
  keepLast: z.number().int().min(1).optional(),
  keepDays: z.number().int().min(1).optional(),
  keepPreSync: z.number().int().min(1).optional(),
});

// No defaults here: they are applied after the stored settings, so it stays
// known what the file itself sets.
const schema = z
  .object({
    destinations: z.array(destinationSchema).default([]),
    schedule: scheduleSchema.optional(),
    instances: z.array(z.string().min(1)).optional(),
    retention: retentionSchema.optional(),
    encryption: z.object({ passphrase: z.string().optional(), passphraseFile: z.string().optional() }).optional(),
  })
  .optional();

// Backup settings stored by the app, in app-settings.json (credentials as
// values: the file is owner-only).
export const storedBackupsSchema = z.object({
  destinations: z
    .array(
      z.discriminatedUnion('type', [
        z.object({ id, type: z.literal('local'), path: z.string().min(1) }),
        z.object({
          id,
          type: z.literal('s3'),
          endpoint: z.string().url().optional(),
          region: z.string().min(1),
          bucket: z.string().min(1),
          prefix: z.string(),
          accessKeyId: z.string().min(1),
          secretAccessKey: z.string().min(1),
          forcePathStyle: z.boolean(),
          insecureTls: z.boolean(),
        }),
        z.object({
          id,
          type: z.literal('webdav'),
          url: z.string().url(),
          username: z.string().optional(),
          password: z.string().optional(),
          insecureTls: z.boolean(),
        }),
      ])
    )
    .default([]),
  schedule: scheduleSchema.optional(),
  instances: z.array(z.string().min(1)).optional(),
  retention: retentionSchema.optional(),
  // false: the built-in DATA_DIR/backups destination is turned off.
  builtIn: z.boolean().optional(),
});

export type StoredBackups = z.infer<typeof storedBackupsSchema>;

function envBool(env: NodeJS.ProcessEnv, name: string): boolean | undefined {
  const v = own(env, name);
  return v === undefined || v === '' ? undefined : v === 'true';
}

function envNum(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const v = own(env, name);
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive whole number`);
  return n;
}

// The environment and config file part of the backup settings.
export function loadBackupsBase(raw: unknown, env: NodeJS.ProcessEnv, dataDir: string | null): BackupsBase {
  const errors: string[] = [];
  const parsed = schema.safeParse(raw ?? undefined);
  const file = (parsed.success ? parsed.data : undefined) ?? { destinations: [] };
  if (!parsed.success) {
    errors.push(`backups: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }

  const destinations: DestinationConfig[] = [];
  for (const d of file.destinations) {
    if (d.type === 'local') destinations.push(d);
    else if (d.type === 's3') {
      const accessKeyId = secretValue(d.accessKeyId, d.accessKeyIdFile);
      const secretAccessKey = secretValue(d.secretAccessKey, d.secretAccessKeyFile);
      if (!accessKeyId || !secretAccessKey) {
        errors.push(`backups destination ${d.id}: accessKeyId and secretAccessKey (or …File) are required`);
        continue;
      }
      destinations.push({
        id: d.id,
        type: 's3',
        endpoint: d.endpoint,
        region: d.region,
        bucket: d.bucket,
        prefix: d.prefix,
        accessKeyId,
        secretAccessKey,
        // Custom endpoints (MinIO, B2, R2, …) mostly want path-style URLs.
        forcePathStyle: d.forcePathStyle ?? Boolean(d.endpoint),
        insecureTls: d.insecureTls,
      });
    } else {
      destinations.push({
        id: d.id,
        type: 'webdav',
        url: d.url,
        username: d.username,
        password: secretValue(d.password, d.passwordFile),
        insecureTls: d.insecureTls,
      });
    }
  }

  // Environment shortcuts.
  const backupDir = own(env, 'BACKUP_DIR');
  if (backupDir) destinations.push({ id: 'local', type: 'local', path: backupDir });
  const bucket = own(env, 'BACKUP_S3_BUCKET');
  if (bucket) {
    const accessKeyId = secretEnv(env, 'BACKUP_S3_ACCESS_KEY_ID');
    const secretAccessKey = secretEnv(env, 'BACKUP_S3_SECRET_ACCESS_KEY');
    const endpoint = own(env, 'BACKUP_S3_ENDPOINT') || undefined;
    if (!accessKeyId || !secretAccessKey) {
      errors.push('BACKUP_S3_ACCESS_KEY_ID and BACKUP_S3_SECRET_ACCESS_KEY (or *_FILE) are required with BACKUP_S3_BUCKET');
    } else {
      destinations.push({
        id: 's3',
        type: 's3',
        endpoint,
        region: own(env, 'BACKUP_S3_REGION') || 'us-east-1',
        bucket,
        prefix: own(env, 'BACKUP_S3_PREFIX') ?? '',
        accessKeyId,
        secretAccessKey,
        forcePathStyle: envBool(env, 'BACKUP_S3_FORCE_PATH_STYLE') ?? Boolean(endpoint),
        insecureTls: envBool(env, 'BACKUP_S3_INSECURE_TLS') ?? false,
      });
    }
  }
  const davUrl = own(env, 'BACKUP_WEBDAV_URL');
  if (davUrl) {
    destinations.push({
      id: 'webdav',
      type: 'webdav',
      url: davUrl,
      username: own(env, 'BACKUP_WEBDAV_USERNAME') || undefined,
      password: secretEnv(env, 'BACKUP_WEBDAV_PASSWORD'),
      insecureTls: envBool(env, 'BACKUP_WEBDAV_INSECURE_TLS') ?? false,
    });
  }
  // Nothing configured: keep backups next to the app's data, if there is any.
  const defaultLocal: DestinationConfig | null =
    destinations.length === 0 && dataDir && own(env, 'BACKUP_DEFAULT_LOCAL') !== 'false'
      ? { id: 'local', type: 'local', path: `${dataDir.replace(/[\\/]+$/, '')}/backups` }
      : null;
  const ids = new Set<string>();
  for (const d of destinations) {
    if (ids.has(d.id)) errors.push(`backups: duplicate destination id "${d.id}"`);
    ids.add(d.id);
  }

  const cron = own(env, 'BACKUP_SCHEDULE');
  let schedule: SyncSchedule | undefined = cron
    ? { type: 'cron', expression: cron, timezone: own(env, 'BACKUP_TIMEZONE') || undefined }
    : file.schedule;
  if (schedule?.type === 'cron') {
    const problem = validateCron(schedule.expression, schedule.timezone);
    if (problem) {
      errors.push(`backups: schedule: ${problem}; automatic backups are off`);
      schedule = { type: 'manual' };
    }
  }

  const retention: Partial<Retention> = {};
  const keepLast = envNum(env, 'BACKUP_KEEP_LAST') ?? file.retention?.keepLast;
  const keepDays = envNum(env, 'BACKUP_KEEP_DAYS') ?? file.retention?.keepDays;
  const keepPreSync = envNum(env, 'BACKUP_KEEP_PRE_SYNC') ?? file.retention?.keepPreSync;
  if (keepLast !== undefined) retention.keepLast = keepLast;
  if (keepDays !== undefined) retention.keepDays = keepDays;
  if (keepPreSync !== undefined) retention.keepPreSync = keepPreSync;

  return {
    destinations,
    defaultLocal,
    ...(schedule ? { schedule } : {}),
    ...(file.instances ? { instances: file.instances } : {}),
    retention,
    passphrase:
      secretEnv(env, 'BACKUP_PASSPHRASE') ?? secretValue(file.encryption?.passphrase, file.encryption?.passphraseFile) ?? null,
    errors,
  };
}

// Applies the stored settings and then the defaults to the environment and
// config file part. The environment wins per destination id and per setting.
// Stored values it overrides, or that no longer work, only produce warnings:
// they never stop the app from starting.
export function resolveBackups(base: BackupsBase, stored?: StoredBackups | null): { config: BackupsConfig; warnings: string[] } {
  const warnings: string[] = [];
  const destinations: DestinationConfig[] = [...base.destinations];
  const destinationSources = new Map<string, BackupSource>(base.destinations.map((d) => [d.id, 'env' as const]));
  if (base.destinations.length === 0 && base.defaultLocal && stored?.builtIn !== false) {
    destinations.push(base.defaultLocal);
    destinationSources.set(base.defaultLocal.id, 'default');
  }
  for (const d of stored?.destinations ?? []) {
    if (destinationSources.has(d.id)) {
      warnings.push(`Backup destination "${d.id}" is also set in the environment or config file (or is the built-in one), which wins.`);
      continue;
    }
    destinations.push({ ...d });
    destinationSources.set(d.id, 'app');
  }

  const pick = <T>(fromEnv: T | undefined, fromApp: T | undefined, fallback: T, label: string): [T, BackupSource] => {
    if (fromEnv !== undefined) {
      if (fromApp !== undefined) warnings.push(`The backup ${label} is also set in the environment or config file, which wins.`);
      return [fromEnv, 'env'];
    }
    return fromApp === undefined ? [fallback, 'default'] : [fromApp, 'app'];
  };

  let storedSchedule = stored?.schedule;
  if (storedSchedule?.type === 'cron') {
    const problem = validateCron(storedSchedule.expression, storedSchedule.timezone);
    if (problem && base.schedule === undefined) {
      warnings.push(`The stored backup schedule doesn't work (${problem}), so automatic backups are off.`);
      storedSchedule = { type: 'manual' };
    } else if (problem) {
      warnings.push(`The stored backup schedule doesn't work (${problem}); the one in the environment or config file is used.`);
      storedSchedule = undefined;
    }
  }
  const [schedule, scheduleSrc] = pick<SyncSchedule>(base.schedule, storedSchedule, { type: 'manual' }, 'schedule');
  const [instances, instancesSrc] = pick<string[]>(base.instances, stored?.instances, [], 'instance selection');
  const r = stored?.retention ?? {};
  const [keepLast, keepLastSrc] = pick(base.retention.keepLast, r.keepLast, DEFAULT_RETENTION.keepLast, 'retention (keep last)');
  const [keepPreSync, keepPreSyncSrc] = pick(base.retention.keepPreSync, r.keepPreSync, DEFAULT_RETENTION.keepPreSync, 'retention (keep before sync)');
  // No age limit by default.
  const [keepDays, keepDaysSrc] = pick<number | undefined>(base.retention.keepDays, r.keepDays, undefined, 'retention (keep days)');

  return {
    config: {
      destinations,
      schedule,
      instances: [...instances],
      retention: { keepLast, ...(keepDays === undefined ? {} : { keepDays }), keepPreSync },
      passphrase: base.passphrase,
      errors: [...base.errors],
      sources: {
        destinations: destinationSources,
        schedule: scheduleSrc,
        instances: instancesSrc,
        retention: { keepLast: keepLastSrc, keepDays: keepDaysSrc, keepPreSync: keepPreSyncSrc },
      },
    },
    warnings,
  };
}

// The environment and config file alone (no stored settings).
export function loadBackupsConfig(raw: unknown, env: NodeJS.ProcessEnv, dataDir: string | null): BackupsConfig {
  return resolveBackups(loadBackupsBase(raw, env, dataDir)).config;
}
