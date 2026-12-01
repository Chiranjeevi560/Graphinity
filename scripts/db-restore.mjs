#!/usr/bin/env node
// Restores a backup from db-backup.mjs into a NEW local database, to check it or read from it. It refuses anything but
// this computer: putting a backup over production is a decision for a person at a terminal, by the runbook's steps.
//
//   BACKUP_PASSPHRASE=… node scripts/db-restore.mjs <file.dump.enc> <new-database-name>
//   BACKUP_PASSPHRASE=… node scripts/db-restore.mjs <file.dump.enc> --decrypt-to <new-file>
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { chmodSync, existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { decryptToFile, isAuthenticated } from '../apps/api/src/backup-crypto.ts';
import { dirname, join } from 'node:path';

const [file, name, target] = process.argv.slice(2);
// For recovering production by hand (docs/RUNBOOK.md): the dump, decrypted and verified, readable by this user only.
if (file && name === '--decrypt-to' && target) {
  if (!existsSync(file)) {
    console.error('There is no backup by that name.');
    process.exit(1);
  }
  if (existsSync(target)) {
    console.error('That file already exists; choose a new name.');
    process.exit(1);
  }
  if (!isAuthenticated(file)) {
    console.error('That backup is in the old, unauthenticated format.');
    process.exit(1);
  }
  // In a new folder only this user can open, beside the target so the move is one step: nothing there beforehand to
  // write through, and gone if this is stopped half-way.
  const work = mkdtempSync(join(dirname(target), '.graphinity-decrypt-'));
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.on(signal, () => {
      rmSync(work, { recursive: true, force: true });
      process.exit(1);
    });
  let done = false;
  try {
    const plain = join(work, 'dump');
    await decryptToFile(file, plain, process.env.BACKUP_PASSPHRASE ?? '');
    chmodSync(plain, 0o600);
    renameSync(plain, target);
    done = true;
  } catch {
    console.error('Not decrypted: a wrong passphrase, or a damaged or changed file.');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  if (!done) process.exit(1);
  console.log('Decrypted. Delete the file when you are done: it holds everything in the database.');
  process.exit(0);
}
if (!file || !name || !/^[a-z][a-z0-9_]{0,40}$/.test(name) || name === 'graphinity') {
  console.error('Usage: node scripts/db-restore.mjs <file.dump.enc> <new-database-name>');
  process.exit(1);
}
const base = process.env.PG_BIN ?? '';
const tool = t => (base ? join(base, t) : t);
const env = {
  ...process.env,
  PGHOST: process.env.GRAPHINITY_DATA ?? join(homedir(), '.local/share/graphinity'),
  PGPORT: '54329',
  PGUSER: 'graphinity_owner',
};
const done = p => new Promise(resolve => p.on('close', resolve));
const run = async (cmd, args) => {
  if ((await done(spawn(cmd, args, { env, stdio: 'inherit' }))) !== 0) process.exit(1);
};
await run(tool('createdb'), [name]);
await run(tool('psql'), [
  '-q',
  '-d',
  name,
  '-c',
  'CREATE SCHEMA IF NOT EXISTS extensions; CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;',
]);
const failed = 'The restore failed: a wrong passphrase, or a damaged or changed file.';
let ok;
if (isAuthenticated(file)) {
  // Decrypted in full first: the tag is only checked at the end, and pg_restore must never read unverified bytes.
  // Plain text sits in `work` for this long, so nothing here may exit before the finally has removed it.
  const work = mkdtempSync(join(tmpdir(), 'graphinity-restore-'));
  const plain = join(work, 'dump');
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.on(signal, () => {
      rmSync(work, { recursive: true, force: true });
      process.exit(1);
    });
  try {
    await decryptToFile(file, plain, process.env.BACKUP_PASSPHRASE ?? '');
    ok =
      (await done(
        spawn(tool('pg_restore'), ['--no-owner', '--exit-on-error', '-d', name, plain], { env, stdio: 'inherit' }),
      )) === 0;
  } catch {
    ok = false;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
} else {
  // An older backup, from before files carried a tag: nothing proves it wasn't changed, so it takes asking for.
  if (!process.argv.includes('--allow-unverified')) {
    console.error('This backup has no tamper protection. If you trust the file, add --allow-unverified.');
    process.exit(1);
  }
  const dec = spawn(
    'openssl',
    ['enc', '-d', '-aes-256-cbc', '-pbkdf2', '-iter', '200000', '-pass', 'env:BACKUP_PASSPHRASE', '-in', file],
    { env, stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const restore = spawn(tool('pg_restore'), ['--no-owner', '--exit-on-error', '-d', name], {
    env,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  dec.stdout.pipe(restore.stdin);
  const [a, b] = await Promise.all([done(dec), done(restore)]);
  ok = a === 0 && b === 0;
}
if (!ok) {
  console.error(failed);
  process.exit(1);
}
console.log(`Restored into local database ${name}.`);
