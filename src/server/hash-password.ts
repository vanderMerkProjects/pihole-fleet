// Prints an argon2id hash for ADMIN_PASSWORD_HASH.
//   docker run --rm -it ghcr.io/vandermerkprojects/pihole-fleet node dist/server/hash-password.js
//   echo -n 'secret' | node dist/server/hash-password.js
import { hash } from '@node-rs/argon2';
import { createInterface } from 'node:readline/promises';
import { MIN_PASSWORD } from '../shared/auth.js';

async function readPassword(): Promise<string> {
  if (process.argv[2]) return process.argv[2];
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const pw = await rl.question('Password: ');
  rl.close();
  return pw;
}

const password = await readPassword();
if (password.length < MIN_PASSWORD) {
  console.error(`Use at least ${MIN_PASSWORD} characters.`);
  process.exit(1);
}
const phc = await hash(password);
console.error('ADMIN_PASSWORD_HASH (plain environment variable, Docker secret file, YAML):');
console.log(phc);
console.error('ADMIN_PASSWORD_HASH for Docker Compose / Portainer stack variables (every $ doubled):');
console.log(phc.replaceAll('$', '$$$$'));
