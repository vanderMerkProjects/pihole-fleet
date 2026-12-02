// Small JSON document store in DATA_DIR (sync jobs, sync baselines, run
// history). Writes are atomic (temp file + rename) so a crash never leaves a
// half-written document, and writes to one document are applied one after
// another in call order, so concurrent writers never interleave. Document
// names are validated, so ids that end up in file names can't escape the
// directory.

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const NAME = /^[a-z0-9][a-z0-9._-]{0,127}$/;

export class Store {
  // Per document: the last queued operation.
  private readonly queues = new Map<string, Promise<unknown>>();

  private constructor(private readonly dir: string) {}

  private enqueue<T>(name: string, op: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(name) ?? Promise.resolve();
    const next = prev.then(op, op);
    const settled = next.catch(() => undefined);
    this.queues.set(name, settled);
    void settled.then(() => {
      if (this.queues.get(name) === settled) this.queues.delete(name);
    });
    return next;
  }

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

  write(name: string, value: unknown): Promise<void> {
    const target = this.path(name);
    // Serialize now: later changes to `value` don't affect this write.
    const text = JSON.stringify(value, null, 2);
    return this.enqueue(name, async () => {
      const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated name inside DATA_DIR
        await writeFile(tmp, text, 'utf8');
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated name inside DATA_DIR
        await rename(tmp, target);
      } catch (err) {
        await rm(tmp, { force: true });
        throw err;
      }
    });
  }

  remove(name: string): Promise<void> {
    const target = this.path(name);
    return this.enqueue(name, () => rm(target, { force: true }));
  }
}
