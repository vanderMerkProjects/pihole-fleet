// Backup configuration from the YAML file (`backups:`) and environment
// shortcuts for simple setups. Credentials can be inline, files (…File) or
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

export interface BackupsConfig {
  destinations: DestinationConfig[];
  schedule: SyncSchedule;
  instances: string[];
  retention: { keepLast: number; keepDays?: number; keepPreSync: number };
  passphrase: string | null;
  errors: string[];
}

const id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'id: lowercase letters, digits and dashes');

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

const schema = z
  .object({
    destinations: z.array(destinationSchema).default([]),
    schedule: z
      .discriminatedUnion('type', [
        z.object({ type: z.literal('manual') }),
        // At most 35791 minutes (~24.8 days): longer delays overflow Node's
        // timers, which would then fire immediately and keep firing.
        z.object({ type: z.literal('interval'), minutes: z.number().int().min(5).max(MAX_INTERVAL_MINUTES) }),
        z.object({ type: z.literal('cron'), expression: z.string().min(9), timezone: z.string().optional() }),
      ])
      .default({ type: 'manual' }),
    instances: z.array(z.string().min(1)).default([]),
    retention: z
      .object({
        keepLast: z.number().int().min(1).default(30),
        keepDays: z.number().int().min(1).optional(),
        keepPreSync: z.number().int().min(1).default(10),
      })
      .default({ keepLast: 30, keepPreSync: 10 }),
    encryption: z.object({ passphrase: z.string().optional(), passphraseFile: z.string().optional() }).optional(),
  })
  .default({
    destinations: [],
    schedule: { type: 'manual' },
    instances: [],
    retention: { keepLast: 30, keepPreSync: 10 },
  });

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

export function loadBackupsConfig(raw: unknown, env: NodeJS.ProcessEnv, dataDir: string | null): BackupsConfig {
  const errors: string[] = [];
  const parsed = schema.safeParse(raw ?? undefined);
  const file = parsed.success ? parsed.data : schema.parse(undefined);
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
  if (destinations.length === 0 && dataDir && own(env, 'BACKUP_DEFAULT_LOCAL') !== 'false') {
    destinations.push({ id: 'local', type: 'local', path: `${dataDir.replace(/[\\/]+$/, '')}/backups` });
  }
  const ids = new Set<string>();
  for (const d of destinations) {
    if (ids.has(d.id)) errors.push(`backups: duplicate destination id "${d.id}"`);
    ids.add(d.id);
  }

  const cron = own(env, 'BACKUP_SCHEDULE');
  let schedule: SyncSchedule = cron
    ? { type: 'cron', expression: cron, timezone: own(env, 'BACKUP_TIMEZONE') || undefined }
    : file.schedule;
  if (schedule.type === 'cron') {
    const problem = validateCron(schedule.expression, schedule.timezone);
    if (problem) {
      errors.push(`backups: schedule: ${problem}; automatic backups are off`);
      schedule = { type: 'manual' };
    }
  }

  return {
    destinations,
    schedule,
    instances: file.instances,
    retention: {
      keepLast: envNum(env, 'BACKUP_KEEP_LAST') ?? file.retention.keepLast,
      keepDays: envNum(env, 'BACKUP_KEEP_DAYS') ?? file.retention.keepDays,
      keepPreSync: envNum(env, 'BACKUP_KEEP_PRE_SYNC') ?? file.retention.keepPreSync,
    },
    passphrase:
      secretEnv(env, 'BACKUP_PASSPHRASE') ?? secretValue(file.encryption?.passphrase, file.encryption?.passphraseFile) ?? null,
    errors,
  };
}
