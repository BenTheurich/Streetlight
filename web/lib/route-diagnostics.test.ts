import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { logRouteFailure } from './route-diagnostics.ts';

function thrownBy(operation: () => unknown): unknown {
  try {
    operation();
  } catch (error) {
    return error;
  }
  throw new Error('Expected a failure');
}

test('route diagnostics log only a fixed operation and category', (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const database = new DatabaseSync(':memory:');
  const errors: Array<[unknown, string]> = [
    [thrownBy(() => database.exec('SELECT private FROM missing')), 'database'],
    [thrownBy(() => readFileSync('private-missing-file')), 'filesystem'],
    [Object.assign(new Error('private'), { code: 'private-code' }), 'unexpected'],
    [new Error('31087 Private Road'), 'unexpected'],
    ['private string', 'unexpected'],
    [null, 'unexpected'],
  ];
  database.close();
  for (const [error] of errors) logRouteFailure('coverage_read', error);
  logRouteFailure('pdf_preparation', new Error('private'), 'map_rendering');
  assert.deepEqual(
    log.mock.calls.map((call) => call.arguments),
    [
      ...errors.map(([, category]) => [
        `{"event":"route_failure","operation":"coverage_read","category":"${category}"}`,
      ]),
      ['{"event":"route_failure","operation":"pdf_preparation","category":"map_rendering"}'],
    ],
  );
});
