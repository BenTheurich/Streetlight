import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../db/migrate.mjs';
import {
  importedSegmentFixture,
  importedTerritoryFixture,
  insertCoverageCompletionFixture,
  withSeededTemeculaDatabase,
} from '../test/persistence-fixtures.ts';
import { getCoverageWorkspace } from './coverage-persistence.ts';
import type { ImportedTerritorySegment } from './overture-import.ts';
import { packetProposalFingerprint } from './packet-finalization.ts';
import {
  finalizePacketBatch,
  getPacketDownloadSelection,
  getPacketGenerationWorkspace,
} from './packet-persistence.ts';
import { generatePacketProposals } from './packet-selection.ts';
import { applyReconciliation, readReconciliation } from './reconciliation-persistence.ts';
import { territoryDraftFromWorkspace } from './territory-client.ts';
import type { Position } from './territory-geometry.ts';
import { getTerritoryWorkspace, replaceTerritoryFromImport } from './territory-persistence.ts';

const START: Position = [-117.1169, 33.5429];
const END: Position = [-117.1149, 33.5439];
const at = (amount: number): Position => [
  START[0] + amount * (END[0] - START[0]),
  START[1] + amount * (END[1] - START[1]),
];

function road(
  source: string,
  index: number,
  homes: number,
  coordinates: Position[],
  activationKind: ImportedTerritorySegment['activationKind'] = 'automatic',
): ImportedTerritorySegment {
  const [first, last] = [coordinates[0], coordinates[coordinates.length - 1]];
  return {
    ...importedSegmentFixture(
      `overture:${source}:${index}`,
      `${source} Road`,
      'residential',
      homes,
      activationKind,
    ),
    sourceSegmentId: source,
    geometry: { type: 'LineString', coordinates },
    addresses: Array.from({ length: homes }, (_, home) => {
      const amount = (home + 0.5) / homes;
      const position: Position = [
        first[0] + amount * (last[0] - first[0]),
        first[1] + amount * (last[1] - first[1]) + 0.0001,
      ];
      return {
        number: String(100 + home),
        street: `${source} Road`,
        locality: 'Temecula',
        postcode: '92591',
        position,
      };
    }),
  };
}

const other = (homes: number) =>
  road('Other', 0, homes, [
    [-117.1189, 33.5459],
    [-117.1179, 33.5459],
  ]);
const whole = road('Long', 0, 90, [START, END]);
const split = [road('Long', 0, 52, [START, at(0.5)]), road('Long', 1, 52, [at(0.5), END])];

function refresh(
  filename: string,
  segments: ImportedTerritorySegment[],
  changes: { activatedSegmentIds?: string[]; excludedSegmentIds?: string[] } = {},
) {
  const draft = { ...territoryDraftFromWorkspace(getTerritoryWorkspace(filename)), ...changes };
  return replaceTerritoryFromImport(draft, importedTerritoryFixture(segments), { filename });
}

function finalizeLongRoad(filename: string): string {
  const requests = [{ quantity: 1, targetHomes: 90 }];
  const { proposals } = generatePacketProposals({
    ...getPacketGenerationWorkspace(filename),
    requests,
  });
  assert.deepEqual(
    proposals.map(({ segments }) => segments.map(({ id }) => id)),
    [['overture:Long:0']],
  );
  return finalizePacketBatch(
    {
      requests,
      proposalFingerprint: packetProposalFingerprint(proposals),
      proposalIndexes: [0],
      customName: null,
    },
    { filename },
  ).packets[0].id;
}

function withSavedRegion(
  segments: ImportedTerritorySegment[],
  run: (filename: string) => void,
): void {
  withSeededTemeculaDatabase((filename) => {
    replaceTerritoryFromImport(
      {
        ...territoryDraftFromWorkspace(getTerritoryWorkspace(filename)),
        activatedSegmentIds: [],
        excludedSegmentIds: [],
      },
      importedTerritoryFixture(segments),
      { filename },
    );
    run(filename);
  });
}

const summary = (filename: string) =>
  getPacketGenerationWorkspace(filename).segments.map(
    ({ id, estimatedHomes, reserved, lastCoveredOn, addresses }) => ({
      id,
      estimatedHomes,
      reserved,
      lastCoveredOn,
      addresses: addresses.length,
    }),
  );

test('a packet keeps its exact street through a split, completion, undo, and later refreshes', () => {
  withSavedRegion([whole, other(5)], (filename) => {
    const packetId = finalizeLongRoad(filename);
    const reserved = {
      id: 'overture:Long:0',
      estimatedHomes: 90,
      reserved: true,
      lastCoveredOn: null,
      addresses: 90,
    };
    const fresh = {
      id: 'overture:Other:0',
      estimatedHomes: 8,
      reserved: false,
      lastCoveredOn: null,
      addresses: 8,
    };
    refresh(filename, [...split, other(8)]);
    assert.deepEqual(summary(filename), [reserved, fresh]);

    const batch = readReconciliation({ filename }).batch;
    assert.ok(batch);
    const completed = applyReconciliation(
      'reconcile',
      { batchId: batch.id, decisions: [{ packetId, outcome: 'taken' }] },
      { filename },
    );
    assert.equal(completed.kind, 'accepted');
    refresh(filename, [...split, other(8)]);
    const [covered, untouched] = summary(filename);
    assert.equal(covered.estimatedHomes, 90);
    assert.equal(covered.reserved, false);
    assert.ok(covered.lastCoveredOn);
    assert.deepEqual(untouched, fresh);

    const undone = applyReconciliation('completion', { packetId, coveredOn: null }, { filename });
    assert.equal(undone.kind, 'accepted');
    refresh(filename, [...split, other(8)]);
    assert.deepEqual(summary(filename), [reserved, fresh]);

    const packet = getPacketDownloadSelection('active', filename).packets[0];
    assert.deepEqual(packet.segments[0].geometry, whole.geometry);
    const database = openDatabase(filename);
    try {
      const archived = database
        .prepare(
          `SELECT s.import_generation, s.is_current
          FROM packet_segments ps JOIN street_segments s ON s.id = ps.street_segment_id
          WHERE ps.packet_id = ?`,
        )
        .get(packetId);
      assert.deepEqual({ ...archived }, { import_generation: 1, is_current: 0 });
    } finally {
      database.close();
    }
  });
});

test('merging a covered section never spreads coverage to its uncovered neighbor', () => {
  withSavedRegion(split, (filename) => {
    insertCoverageCompletionFixture('overture:Long:1', '2026-07-01', filename);
    refresh(filename, [road('Long', 0, 104, [START, END])]);
    assert.deepEqual(
      getCoverageWorkspace(filename).segments.map(({ id, geometry, lastCoveredOn }) => [
        id,
        geometry,
        lastCoveredOn,
      ]),
      [
        ['overture:Long:0', split[0].geometry, null],
        ['overture:Long:1', split[1].geometry, '2026-07-01'],
      ],
    );
  });
});

test('cancelled packets without coverage do not hold back a refreshed split', () => {
  withSavedRegion([whole], (filename) => {
    const packetId = finalizeLongRoad(filename);
    const batch = readReconciliation({ filename }).batch;
    assert.ok(batch);
    applyReconciliation(
      'reconcile',
      { batchId: batch.id, decisions: [{ packetId, outcome: 'discarded' }] },
      { filename },
    );
    refresh(filename, split);
    assert.deepEqual(
      getTerritoryWorkspace(filename).segments.map(({ id }) => id),
      ['overture:Long:0', 'overture:Long:1'],
    );
  });
});

test('an ambiguous replacement rolls back the region, history, and import generation', () => {
  withSavedRegion([whole, other(5)], (filename) => {
    finalizeLongRoad(filename);
    const before = getTerritoryWorkspace(filename);
    const bend: Position = [at(0.5)[0], at(0.5)[1] + 0.00003];
    const redrawn = { ...road('New', 0, 90, [START, bend, END]), streetName: whole.streetName };
    const state = () => {
      const database = openDatabase(filename);
      try {
        return database
          .prepare(
            `SELECT (SELECT COUNT(*) FROM street_segments) AS segments,
              (SELECT COUNT(*) FROM segment_addresses) AS addresses,
              (SELECT COUNT(*) FROM map_buildings) AS buildings,
              (SELECT import_generation FROM territories WHERE id = ?) AS generation`,
          )
          .get(before.id);
      } finally {
        database.close();
      }
    };
    const saved = state();
    assert.throws(() => refresh(filename, [redrawn, other(8)]), {
      name: 'TerritoryIdentityConflictError',
    });
    assert.deepEqual(getTerritoryWorkspace(filename), before);
    assert.deepEqual(state(), saved);
    // Only that refresh stops; a later usable import still succeeds.
    refresh(filename, [...split, other(8)]);
    assert.equal(getTerritoryWorkspace(filename).totals.allHomes, 98);
  });
});

test('conflicting or orphaned history rolls back the refresh and leaves every record alone', () => {
  for (const orphaned of [false, true]) {
    withSavedRegion([whole, other(5)], (filename) => {
      finalizeLongRoad(filename);
      const database = openDatabase(filename);
      const state = () =>
        JSON.stringify([
          database.prepare('SELECT * FROM street_segments ORDER BY id').all(),
          database.prepare('SELECT * FROM packet_segments ORDER BY packet_id').all(),
          database.prepare('SELECT id, import_generation FROM territories ORDER BY id').all(),
        ]);
      try {
        // Older refreshes could leave a packet on an archived row whose ID moved or disappeared.
        database
          .prepare(
            "UPDATE street_segments SET is_current = 0 WHERE import_segment_id = 'overture:Long:0'",
          )
          .run();
        if (!orphaned) {
          database
            .prepare(
              `INSERT INTO street_segments
                (id, church_id, territory_id, import_segment_id, source_segment_id, road_group_id,
                  road_class, street_name, geometry_geojson, estimated_homes, activation_kind,
                  import_generation)
              SELECT id || ':moved', church_id, territory_id, import_segment_id, source_segment_id,
                road_group_id, road_class, street_name, ?, estimated_homes, activation_kind,
                import_generation + 1
              FROM street_segments WHERE import_segment_id = 'overture:Long:0'`,
            )
            .run(JSON.stringify(split[1].geometry));
        }
        const saved = state();
        assert.throws(() => refresh(filename, [...split, other(8)]), {
          name: 'TerritoryIdentityConflictError',
        });
        assert.equal(state(), saved);
      } finally {
        database.close();
      }
    });
  }
});

test('a covered street stays available when the source reclassifies it', () => {
  withSavedRegion([whole], (filename) => {
    insertCoverageCompletionFixture('overture:Long:0', '2026-07-01', filename);
    refresh(filename, [{ ...whole, activationKind: 'hidden' }]);
    const [segment] = getCoverageWorkspace(filename).segments;
    assert.equal(segment.id, 'overture:Long:0');
    assert.equal(segment.lastCoveredOn, '2026-07-01');
    assert.equal(getTerritoryWorkspace(filename).segments[0].eligible, true);
  });
});

test('draft activations and exclusions made on a split road stay on the exact saved sections', () => {
  const hiddenSplit = split.map((segment) => ({ ...segment, activationKind: 'hidden' as const }));
  withSavedRegion([...hiddenSplit, other(5)], (filename) => {
    const saved = refresh(filename, [road('Long', 0, 104, [START, END], 'hidden'), other(8)], {
      activatedSegmentIds: ['overture:Long:1'],
      excludedSegmentIds: ['overture:Long:1', 'overture:Other:0'],
    });
    assert.deepEqual(
      saved.segments.map(({ id, activationKind, manuallyExcluded, geometry }) => ({
        id,
        activationKind,
        manuallyExcluded,
        geometry,
      })),
      [
        {
          id: 'overture:Long:0',
          activationKind: 'hidden',
          manuallyExcluded: false,
          geometry: split[0].geometry,
        },
        {
          id: 'overture:Long:1',
          activationKind: 'manual',
          manuallyExcluded: true,
          geometry: split[1].geometry,
        },
        {
          id: 'overture:Other:0',
          activationKind: 'automatic',
          manuallyExcluded: true,
          geometry: other(5).geometry,
        },
      ],
    );
  });
});
