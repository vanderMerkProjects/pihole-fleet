// Reading operator-provided secrets: plain values, environment variables, and
// files (Docker secrets, mounted credential files).

import { readFileSync } from 'node:fs';
import { own } from '../shared/safe.js';

// Reads a file whose path the operator configured (CONFIG_FILE, *_FILE
// secrets, passwordFile, …). These paths come from the deployment, never from
// requests, and must allow arbitrary mounts such as /run/secrets.
export function readOperatorFile(path: string): string {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- operator-configured path, see above
  return readFileSync(path, 'utf8');
}

// Reads VAR, or the contents of the file named by VAR_FILE (Docker secrets).
export function secretEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = own(env, name);
  if (direct) return direct;
  const file = own(env, `${name}_FILE`);
  if (file) return readOperatorFile(file).trim();
  return undefined;
}

// A secret given inline or as a file path (YAML `x` / `xFile`).
export function secretValue(inline: string | undefined, file: string | undefined): string | undefined {
  if (inline) return inline;
  if (file) return readOperatorFile(file).trim();
  return undefined;
}
