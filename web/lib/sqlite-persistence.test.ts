import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { withImmediateTransaction } from './sqlite-persistence.ts';

test('writes wait for a brief lock and fail after a bounded wait', async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'streetlight-busy-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'busy.db');
  const setup = new DatabaseSync(filename);
  setup.exec('CREATE TABLE entries (id INTEGER PRIMARY KEY)');
  setup.close();

  // Waiting is synchronous, so the brief lock must be held by another process.
  const holder = spawn(
    process.execPath,
    [
      '-e',
      `const { DatabaseSync } = require('node:sqlite');
       const database = new DatabaseSync(process.argv[1]);
       database.exec('BEGIN IMMEDIATE');
       process.stdout.write('locked');
       setTimeout(() => { database.exec('COMMIT'); database.close(); }, 300);`,
      filename,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const exited = once(holder, 'exit');
  await once(holder.stdout, 'data');
  withImmediateTransaction(filename, (database) =>
    database.exec('INSERT INTO entries DEFAULT VALUES'),
  );
  assert.deepEqual(await exited, [0, null]);

  const blocker = new DatabaseSync(filename);
  try {
    blocker.exec('BEGIN IMMEDIATE');
    const started = performance.now();
    assert.throws(() => withImmediateTransaction(filename, () => undefined), /database is locked/);
    const waited = performance.now() - started;
    assert.ok(waited >= 4_000 && waited < 20_000, `waited ${waited}ms`);
    blocker.exec('ROLLBACK');
    assert.equal(blocker.prepare('SELECT COUNT(*) AS count FROM entries').get()?.count, 1);
  } finally {
    blocker.close();
  }
});
