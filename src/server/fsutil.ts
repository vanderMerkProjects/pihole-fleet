import { rename } from 'node:fs/promises';

// Moves a temp file over its target. On Windows, replacing a file that
// another process (antivirus, search indexer, backup tool) has open for a
// moment fails with EPERM, EACCES or EBUSY; that is retried briefly before
// giving up. Elsewhere the rename is attempted once.
export async function replaceFile(tmp: string, target: string): Promise<void> {
  const retryable = new Set(['EPERM', 'EACCES', 'EBUSY']);
  for (let attempt = 0; ; attempt++) {
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- callers pass validated paths
      await rename(tmp, target);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (process.platform !== 'win32' || !retryable.has(code) || attempt >= 10) throw err;
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}
