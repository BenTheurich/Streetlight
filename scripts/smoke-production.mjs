import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function checkHealth(address, timeoutMs = 30_000) {
  const origin = new URL(address);
  assert.ok(
    origin.protocol === 'https:' ||
      (origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname)),
    'Use the deployed HTTPS URL or an explicit localhost test URL',
  );
  // The signal also covers reading the body, so a stalled response cannot hang the check.
  const response = await fetch(new URL('/api/health', origin), {
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  assert.equal(response.status, 200, `Health returned ${response.status}`);
  assert.deepEqual(await response.json(), { status: 'ok' }, 'Health returned unexpected JSON');
  return origin.origin;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  console.log(`Streetlight health passed: ${await checkHealth(process.argv[2])}`);
}
