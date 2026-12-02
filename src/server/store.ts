// Small JSON document store in DATA_DIR (sync jobs, sync baselines, run
// history). Writes are atomic (temp file + rename) so a crash never leaves a
// half-written document. Document names are validated, so ids that end up in
// file names can't escape the directory.

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const NAME = /^[a-z0-9][a-z0-9._-]{0,127}$/;

export class Store {
  private constructor(private readonly dir: string) {}

  // Creates the directory if needed and checks it is writable.
  static async open(dir: string): Promise<Store> {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- DATA_DIR is operator configuration
    await mkdir(dir, { recursive: true });
    const store = new Store(dir);
    await store.write('.write-test', { ok: true });
    await store.remove('.write-test');
    return store;
  }

  private path(name: string): string {
    if (!NAME.test(name) && name !== '.write-test') throw new Error(`Invalid document name: ${name}`);
    return join(this.dir, `${name}.json`);
  }

  async read<T>(name: string, fallback: T): Promise<T> {
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated name inside DATA_DIR
      return JSON.parse(await readFile(this.path(name), 'utf8')) as T;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
      throw err;
    }
  }

  async write(name: string, value: unknown): Promise<void> {
    const target = this.path(name);
    const tmp = `${target}.${process.pid}.tmp`;
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated name inside DATA_DIR
    await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated name inside DATA_DIR
    await rename(tmp, target);
  }

  async remove(name: string): Promise<void> {
    await rm(this.path(name), { force: true });
  }
}
