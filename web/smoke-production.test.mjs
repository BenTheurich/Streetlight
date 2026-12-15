import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkHealth } from '../scripts/smoke-production.mjs';

const script = fileURLToPath(new URL('../scripts/smoke-production.mjs', import.meta.url));

function runCommand(origin) {
  // Bound process startup too, which the script's own request timeout cannot cover.
  return promisify(execFile)(process.execPath, [script, origin], { timeout: 60_000 });
}

async function withServer(respond, run) {
  const server = createServer(respond).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

function json(status, body) {
  return (_request, response) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };
}

test('the smoke command passes only for the exact public health response', async () => {
  const paths = [];
  await withServer(
    (request, response) => {
      paths.push(request.url);
      json(200, { status: 'ok' })(request, response);
    },
    async (origin) => {
      const { stdout } = await runCommand(origin);
      assert.equal(stdout.trim(), `Streetlight health passed: ${origin}`);
    },
  );
  assert.deepEqual(paths, ['/api/health']);
  await withServer(json(503, { status: 'unavailable' }), async (origin) => {
    await assert.rejects(runCommand(origin), { code: 1 });
    await assert.rejects(checkHealth(origin), /Health returned 503/);
  });
  for (const body of [{ status: 'unavailable' }, { status: 'ok', extra: true }]) {
    await withServer(json(200, body), (origin) =>
      assert.rejects(checkHealth(origin), /unexpected JSON/),
    );
  }
});

test('the smoke check rejects redirects and plain HTTP to a remote host', async () => {
  await withServer(
    (_request, response) => response.writeHead(302, { location: '/sign-in' }).end(),
    (origin) => assert.rejects(checkHealth(origin)),
  );
  await assert.rejects(checkHealth('http://streetlight.example'), /Use the deployed HTTPS URL/);
});

test('the smoke check times out before headers or during the body', async () => {
  for (const respond of [
    () => {},
    (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"status":');
    },
  ]) {
    await withServer(respond, (origin) =>
      assert.rejects(checkHealth(origin, 200), { name: 'TimeoutError' }),
    );
  }
});
