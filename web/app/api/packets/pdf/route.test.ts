import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { migrateDatabase, openDatabase } from '../../../../db/migrate.mjs';
import { seedDatabase } from '../../../../db/seed.mjs';
import { authenticatedRoute } from '../../../../lib/authenticated-route.ts';
import {
  type FounderIdentityAdapter,
  listFounderChurchAccounts,
} from '../../../../lib/founder-church-accounts.ts';
import { withTemeculaWorkspace } from '../../../../test/workspace-fixtures.ts';
import { getPacketPdf as GET } from './route.ts';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z3z8AAAAASUVORK5CYII=',
  'base64',
);

function withDatabase(run: (filename: string) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(path.join(tmpdir(), 'streetlight-pdf-route-'));
  const filename = path.join(directory, 'streetlight.db');
  const database = openDatabase(filename);
  migrateDatabase(database);
  seedDatabase(database, { authOrganizationId: 'org_test_temecula' });
  const segment = database
    .prepare(
      `SELECT id FROM street_segments
      WHERE church_id = 'church-temecula-pilot' AND is_current = 1
      ORDER BY id LIMIT 1`,
    )
    .get() as { id: string };
  database
    .prepare(
      `INSERT INTO batches (id, church_id, name, status, finalized_at)
      VALUES ('batch-pdf', 'church-temecula-pilot', 'PDF batch', 'finalized',
        '2026-07-28T19:30:00.000Z')`,
    )
    .run();
  database
    .prepare(
      `INSERT INTO packets
        (id, church_id, batch_id, packet_code, start_address, estimated_homes, status,
          sequence_number, start_longitude, start_latitude)
      VALUES ('packet-pdf', 'church-temecula-pilot', 'batch-pdf', 'TEM-PDF-001',
        '31087 Nicolas Rd, Temecula, CA 92591', 32, 'active', 0, -117.116885, 33.54293)`,
    )
    .run();
  database
    .prepare(
      `INSERT INTO packet_segments
        (church_id, packet_id, street_segment_id, sequence_number)
      VALUES ('church-temecula-pilot', 'packet-pdf', ?, 0)`,
    )
    .run(segment.id);
  database.close();
  const originalDatabase = process.env.STREETLIGHT_DATABASE_PATH;
  process.env.STREETLIGHT_DATABASE_PATH = filename;
  return withTemeculaWorkspace(() => run(filename)).finally(() => {
    if (originalDatabase === undefined) delete process.env.STREETLIGHT_DATABASE_PATH;
    else process.env.STREETLIGHT_DATABASE_PATH = originalDatabase;
    rmSync(directory, { recursive: true, force: true });
  });
}

const renderMaps = async (selection: { packets: Array<{ id: string }> }) =>
  new Map(selection.packets.map(({ id }) => [id, new Uint8Array(png)]));

function counts(filename: string): number[] {
  const database = openDatabase(filename);
  try {
    return ['batches', 'packets', 'packet_segments', 'coverage_events'].map(
      (table) =>
        (
          database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
            count: number;
          }
        ).count,
    );
  } finally {
    database.close();
  }
}

test('PDF selection failures recover only after retrying the same batch or scope', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  await withDatabase(async (filename) => {
    const provider: FounderIdentityAdapter = {
      async listMemberships() {
        return [];
      },
      async listInvitations() {
        return [];
      },
      async getInvitation() {
        throw new Error('Unexpected invitation read');
      },
      async getUser() {
        throw new Error('Unexpected user read');
      },
    };
    const download = authenticatedRoute(
      (request) => GET(request, { renderMaps }),
      async () => ({
        user: { id: 'user_pdf', email: 'pdf@example.test' },
        organizationId: 'org_test_temecula',
      }),
      filename,
      false,
      'pdf_preparation',
    );
    const database = openDatabase(filename);
    try {
      database.exec(`INSERT INTO batches (id,church_id,name,status,finalized_at)
        VALUES ('batch-other','church-temecula-pilot','Other batch','finalized','2026-07-27T19:30:00Z');
        INSERT INTO packets (id,church_id,batch_id,packet_code,start_address,estimated_homes,status,sequence_number,start_longitude,start_latitude)
        VALUES ('packet-other','church-temecula-pilot','batch-other','TEM-OTHER','Other Road',10,'active',0,-117.11,33.54);`);
      const before = counts(filename);
      for (const [query, target] of [
        ['scope=batch&batchId=batch-pdf', 'batch-pdf'],
        ['scope=newest', 'newest'],
        ['scope=active', 'active'],
      ]) {
        database.exec("UPDATE packets SET start_longitude=NULL WHERE id='packet-pdf'");
        const failed = await download(
          new Request(`http://streetlight.local/api/packets/pdf?${query}`),
        );
        assert.equal(failed.status, 500);
        assert.deepEqual(await failed.json(), { error: 'Could not create packet PDF' });
        database.exec("UPDATE packets SET start_longitude=-117.116885 WHERE id='packet-pdf'");
        assert.equal(
          (
            await download(
              new Request(
                'http://streetlight.local/api/packets/pdf?scope=batch&batchId=batch-other',
              ),
            )
          ).status,
          200,
        );
        const rows = database
          .prepare('SELECT * FROM account_activity ORDER BY id DESC LIMIT 2')
          .all()
          .reverse();
        assert.deepEqual(
          rows.map(({ outcome, target_id }) => [outcome, target_id]),
          [
            ['failed', target],
            ['succeeded', 'batch-other'],
          ],
        );
        assert.ok(
          rows.every(
            (row) => row.church_id === 'church-temecula-pilot' && row.user_id === 'user_pdf',
          ),
        );
        assert.doesNotMatch(JSON.stringify(rows), /Packet starting point missing|Other Road/);
        const readIssue = async () =>
          (await listFounderChurchAccounts(filename, provider)).churches
            .find((church) => church.id === 'church-temecula-pilot')
            ?.issues.find((issue) => issue.id === `activity-${rows[0].id}`);
        assert.equal((await readIssue())?.resolvedAt, null);
        const retried = await download(
          new Request(`http://streetlight.local/api/packets/pdf?${query}`),
        );
        assert.equal(retried.status, 200);
        assert.equal(retried.headers.get('content-type'), 'application/pdf');
        assert.ok((await readIssue())?.resolvedAt);
        assert.deepEqual(counts(filename), before);
      }
      assert.deepEqual(
        log.mock.calls.map((call) => call.arguments),
        [
          ['{"event":"route_failure","operation":"pdf_preparation","category":"unexpected"}'],
          ['{"event":"route_failure","operation":"pdf_preparation","category":"unexpected"}'],
          ['{"event":"route_failure","operation":"pdf_preparation","category":"unexpected"}'],
        ],
      );
    } finally {
      database.close();
    }
  });
});

test('GET downloads the selected packet scope without database mutation', async () => {
  await withDatabase(async (filename) => {
    const before = counts(filename);
    for (const scope of ['newest', 'active']) {
      const response = await GET(
        new Request(`http://streetlight.local/api/packets/pdf?scope=${scope}`),
        { renderMaps },
      );
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'application/pdf');
      assert.match(response.headers.get('content-disposition') ?? '', /\.pdf"/);
      const document = await PDFDocument.load(await response.arrayBuffer());
      assert.equal(document.getPageCount(), 1);
      assert.deepEqual(counts(filename), before);
    }
  });
});

test('GET rejects invalid or empty download scopes', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  await withDatabase(async (filename) => {
    const invalid = await GET(
      new Request('http://streetlight.local/api/packets/pdf?scope=everything'),
      { renderMaps },
    );
    assert.equal(invalid.status, 400);

    const database = openDatabase(filename);
    database.prepare("DELETE FROM batches WHERE id = 'batch-pdf'").run();
    database.close();
    const empty = await GET(new Request('http://streetlight.local/api/packets/pdf?scope=newest'), {
      renderMaps,
    });
    assert.equal(empty.status, 404);
    assert.equal(log.mock.callCount(), 0);
  });
});

test('GET reports an open-map render failure without returning a partial PDF', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  await withDatabase(async () => {
    const response = await GET(
      new Request('http://streetlight.local/api/packets/pdf?scope=newest'),
      {
        renderMaps: async () => {
          throw new Error('Could not render packet maps');
        },
      },
    );
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: 'Could not render packet maps' });
    assert.deepEqual(
      log.mock.calls.map((call) => call.arguments),
      [['{"event":"route_failure","operation":"pdf_preparation","category":"map_rendering"}']],
    );
  });
});

test('a batch download and retry retain the requested batch after another batch is finalized', async (t) => {
  t.mock.method(console, 'error', () => {});
  await withDatabase(async (filename) => {
    const database = openDatabase(filename);
    database.exec(`
      INSERT INTO batches (id, church_id, name, status, finalized_at)
      VALUES ('batch-later', 'church-temecula-pilot', 'Later batch', 'finalized',
        '2026-07-29T19:30:00.000Z');
      INSERT INTO packets (id, church_id, batch_id, packet_code, start_address,
        estimated_homes, status, sequence_number, start_longitude, start_latitude)
      VALUES ('packet-later', 'church-temecula-pilot', 'batch-later', 'TEM-PDF-002',
        '1 Main Street', 10, 'active', 0, -117.116885, 33.54293);
    `);
    database.close();
    const selections: string[][] = [];
    let fail = true;
    const options = {
      renderMaps: async (selection: { packets: Array<{ id: string }> }) => {
        selections.push(selection.packets.map(({ id }) => id));
        if (fail) throw new Error('Could not render packet maps');
        return renderMaps(selection);
      },
    };
    const url = 'http://streetlight.local/api/packets/pdf?scope=batch&batchId=batch-pdf';
    assert.equal((await GET(new Request(url), options)).status, 502);
    fail = false;
    assert.equal((await GET(new Request(url), options)).status, 200);
    assert.deepEqual(selections, [['packet-pdf'], ['packet-pdf']]);
    await GET(new Request('http://streetlight.local/api/packets/pdf?scope=newest'), options);
    assert.deepEqual(selections.at(-1), ['packet-later']);
    await GET(new Request('http://streetlight.local/api/packets/pdf?scope=active'), options);
    assert.deepEqual(selections.at(-1), ['packet-pdf', 'packet-later']);
  });
});

test('batch downloads reject malformed targets and cannot read another church or draft batch', async () => {
  await withDatabase(async (filename) => {
    for (const query of [
      'scope=batch',
      'scope=batch&batchId=',
      'scope=batch&batchId=%20',
      'scope=batch&batchId=batch-pdf&batchId=other',
      'scope=active&batchId=batch-pdf',
      'scope=newest&scope=batch&batchId=batch-pdf',
    ]) {
      assert.equal(
        (
          await GET(new Request(`http://streetlight.local/api/packets/pdf?${query}`), {
            renderMaps,
          })
        ).status,
        400,
        query,
      );
    }
    const database = openDatabase(filename);
    database.exec(`
      INSERT INTO churches (id, name, time_zone) VALUES ('other-church', 'Other church', 'UTC');
      INSERT INTO batches (id, church_id, name, status, finalized_at)
      VALUES ('private-batch', 'other-church', 'Private batch', 'finalized', '2026-07-30T00:00:00Z');
      INSERT INTO packets (id, church_id, batch_id, packet_code, start_address,
        estimated_homes, status, sequence_number, start_longitude, start_latitude)
      VALUES ('private-packet', 'other-church', 'private-batch', 'OTHER-001',
        'Private address', 10, 'active', 0, 0, 0);
      UPDATE batches SET finalized_at = NULL, status = 'draft' WHERE id = 'batch-pdf';
    `);
    database.close();
    for (const batchId of ['private-batch', 'batch-pdf', 'missing-batch']) {
      const response = await GET(
        new Request(`http://streetlight.local/api/packets/pdf?scope=batch&batchId=${batchId}`),
        {
          renderMaps: async () => {
            throw new Error('Must not render inaccessible batches');
          },
        },
      );
      assert.equal(response.status, 404, batchId);
    }
  });
});
