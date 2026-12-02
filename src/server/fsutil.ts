import { rename } from 'node:fs/promises';

const RETRYABLE = new Set(['EPERM', 'EACCES', 'EBUSY']);
const MAX_RETRIES = 10;

function retryable(err: unknown): boolean {
  return process.platform === 'win32' && RETRYABLE.has((err as NodeJS.ErrnoException).code ?? '');
}

// Moves a temp file over its target. On Windows, replacing a file that
// another process (antivirus, search indexer, backup tool) has open for a
// moment fails with EPERM, EACCES or EBUSY; that is retried briefly before
// giving up. Elsewhere the rename is attempted once. The last error is
// passed on to the caller.
export async function replaceFile(tmp: string, target: string, retry = 0): Promise<void> {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- callers pass validated paths
    await rename(tmp, target);
  } catch (err) {
    if (retry >= MAX_RETRIES || !retryable(err)) throw err;
    await new Promise((resolve) => setTimeout(resolve, 20 * (retry + 1)));
    return replaceFile(tmp, target, retry + 1);
  }
}
