import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from './migrate.mjs';
import { checkDatabase, initializeDatabase } from './production-database.mjs';

function temporaryDirectory(t) {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'streetlight-production-test-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('check refuses missing, blank, and unrelated databases without changing them', (t) => {
  const directory = temporaryDirectory(t);
  const filename = path.join(directory, 'streetlight.db');
  assert.throws(() => checkDatabase(filename), /Refusing to create a blank one/);
  assert.deepEqual(readdirSync(directory), []);
  writeFileSync(filename, '');
  assert.throws(() => checkDatabase(filename), /not a usable Streetlight database/);
  assert.equal(statSync(filename).size, 0);
  writeFileSync(filename, 'not a SQLite database');
  assert.throws(() => checkDatabase(filename), /not a usable Streetlight database/);
  rmSync(filename);
  const other = openDatabase(filename);
  other.exec('CREATE TABLE notes (id TEXT)');
  other.close();
  assert.throws(() => checkDatabase(filename), /not a usable Streetlight database/);
});

test('initialize creates an empty private database once and never overwrites', (t) => {
  const directory = temporaryDirectory(t);
  const filename = path.join(directory, 'streetlight.db');
  assert.throws(() => initializeDatabase(path.join(directory, 'absent', 'streetlight.db')));
  writeFileSync(`${filename}-wal`, 'recoverable data');
  assert.throws(() => initializeDatabase(filename), /Refusing to initialize/);
  rmSync(`${filename}-wal`);
  initializeDatabase(filename);
  assert.deepEqual(readdirSync(directory), ['streetlight.db']);
  if (process.platform !== 'win32') assert.equal(statSync(filename).mode & 0o777, 0o600);
  assert.equal(checkDatabase(filename), filename);
  const bytes = readFileSync(filename);
  assert.throws(() => initializeDatabase(filename), /Refusing to initialize/);
  assert.deepEqual(readFileSync(filename), bytes);
});

test('production startup fails on an empty volume and starts after explicit initialization', {
  skip: process.platform === 'win32',
}, (t) => {
  const directory = temporaryDirectory(t);
  const app = path.join(directory, 'app');
  const data = path.join(directory, 'data');
  const commands = path.join(directory, 'commands');
  const next = path.join(app, 'node_modules/next/dist/bin');
  for (const name of [data, commands, next]) mkdirSync(name, { recursive: true });
  cpSync(import.meta.dirname, path.join(app, 'db'), { recursive: true });
  writeFileSync(path.join(next, 'next'), "console.log('next started');\n");
  // Only the container paths and the mount check are substituted.
  writeFileSync(path.join(commands, 'mountpoint'), '#!/bin/sh\nexit 0\n');
  chmodSync(path.join(commands, 'mountpoint'), 0o755);
  const script = path.join(directory, 'start.sh');
  writeFileSync(
    script,
    readFileSync(path.join(import.meta.dirname, '../../scripts/start-production.sh'), 'utf8')
      .replaceAll('/app/web', app)
      .replaceAll('/data', data),
  );
  const filename = path.join(data, 'streetlight.db');
  const start = () =>
    spawnSync('sh', [script], {
      encoding: 'utf8',
      env: {
        PATH: `${commands}:${path.dirname(process.execPath)}:${process.env.PATH}`,
        STREETLIGHT_DATABASE_PATH: filename,
        STREETLIGHT_TRUST_CLOUDFLARE: '1',
      },
    });

  const refused = start();
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /Database is missing/);
  assert.doesNotMatch(refused.stdout, /next started/);
  assert.equal(existsSync(filename), false);

  initializeDatabase(filename);
  const started = start();
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stdout, /next started/);
});
