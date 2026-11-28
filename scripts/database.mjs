import { spawnSync } from 'node:child_process';
import { closeSync, linkSync, mkdtempSync, openSync, rmdirSync, unlinkSync, statSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const [operation, filename] = process.argv.slice(2);
const database = process.env.PGDATABASE;

function run(program, args, capture = false) {
  const executable = process.env.CONSENSUS_PG_BIN ? join(process.env.CONSENSUS_PG_BIN, program) : program;
  const result = spawnSync(executable, args, {
    env: { ...process.env, PGCONNECT_TIMEOUT: process.env.PGCONNECT_TIMEOUT ?? '5' },
    encoding: 'utf8', stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(program + ' failed (' + (result.status ?? result.signal) + ').');
  return result.stdout?.trim();
}

try {
  if (!['backup', 'restore'].includes(operation) || !filename || !database || /^(postgres(?:ql)?:\/\/)|=/i.test(database)) {
    throw new Error('Set PGDATABASE and run node scripts/database.mjs backup <archive.dump|directory> or restore <archive.dump>.');
  }
  const path = resolve(filename);
  const stamp = new Date().toISOString().replaceAll(':', '').replaceAll('-', '');
  const destination = operation === 'backup' && statSync(path, { throwIfNoEntry: false })?.isDirectory()
    ? join(path, `consensus-${stamp}.dump`) : path;
  if (operation === 'backup') {
    if (existsSync(destination)) throw new Error('The backup destination already exists.');
    const directory = mkdtempSync(join(dirname(destination), '.consensus-dump-'));
    const temporary = join(directory, 'backup.dump');
    try {
      closeSync(openSync(temporary, 'wx', 0o600));
      run('pg_dump', ['--no-password', '--format=custom', '--file', temporary]);
      linkSync(temporary, destination);
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
      rmdirSync(directory);
    }
    console.log('Backup written to ' + destination);
  } else {
    const populated = run('psql', ['--no-password', '--no-psqlrc', '--tuples-only', '--no-align', '--set', 'ON_ERROR_STOP=1',
      '--command', `SELECT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE c.relkind IN ('r','p','v','m','S','f') AND n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema')`], true);
    if (populated !== 'f') throw new Error('Restore requires a fresh, empty database.');
    run('pg_restore', ['--no-password', '--dbname', database, '--single-transaction', '--exit-on-error', '--no-owner', '--no-privileges', destination]);
    console.log('Backup restored to ' + database);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
