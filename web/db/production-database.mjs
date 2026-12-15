import { chmodSync, existsSync, linkSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { migrateDatabase, openDatabase } from './migrate.mjs';

export function checkDatabase(filename) {
  const databasePath = path.resolve(filename);
  if (!existsSync(databasePath)) {
    throw new Error(
      `Database is missing: ${databasePath}. Refusing to create a blank one. ` +
        'Restore a snapshot, or initialize explicitly only for a brand-new installation.',
    );
  }
  let database;
  try {
    // Opening for writing lets SQLite roll back a journal left by an interrupted process.
    database = new DatabaseSync(databasePath, { timeout: 5_000 });
    const foundation = database
      .prepare("SELECT 1 FROM schema_migrations WHERE name = '001_foundation.sql'")
      .get();
    if (!foundation) throw new Error('the foundation migration is not recorded');
    database.prepare('SELECT id FROM churches LIMIT 1').get();
  } catch (error) {
    throw new Error(
      `${databasePath} is not a usable Streetlight database (${error.message}). ` +
        'Keep the file for diagnosis and follow the recovery procedure.',
      { cause: error },
    );
  } finally {
    database?.close();
  }
  return databasePath;
}

export function initializeDatabase(filename) {
  const databasePath = path.resolve(filename);
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    if (existsSync(`${databasePath}${suffix}`)) {
      throw new Error(`Refusing to initialize over existing file: ${databasePath}${suffix}`);
    }
  }
  // The parent must already exist so a mistyped or unmounted path fails.
  const directory = mkdtempSync(path.join(path.dirname(databasePath), '.streetlight-initialize-'));
  try {
    const stagedPath = path.join(directory, 'new.db');
    const database = openDatabase(stagedPath);
    try {
      migrateDatabase(database);
    } finally {
      database.close();
    }
    chmodSync(stagedPath, 0o600);
    linkSync(stagedPath, databasePath);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  return databasePath;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [operation, filename, ...extra] = process.argv.slice(2);
  try {
    if (!['check', 'initialize'].includes(operation) || !filename || extra.length) {
      throw new Error('Usage: node db/production-database.mjs <check|initialize> <database.db>');
    }
    if (operation === 'check') console.log(`Database ready: ${checkDatabase(filename)}`);
    else console.log(`Initialized empty database: ${initializeDatabase(filename)}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
