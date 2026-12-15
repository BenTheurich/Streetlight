import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { migrateDatabase, openDatabase } from '../db/migrate.mjs';
import { seedDatabase } from '../db/seed.mjs';
import { insertCoverageCompletionFixture } from '../test/persistence-fixtures.ts';
import { withTemeculaWorkspace } from '../test/workspace-fixtures.ts';
import { getCoverageWorkspace } from './coverage-persistence.ts';
import type { ImportedTerritoryInput } from './overture-import.ts';
import { type PacketFinalizationInput, packetProposalFingerprint } from './packet-finalization.ts';
import {
  finalizePacketBatch,
  getPacketDownloadSelection,
  getPacketGenerationWorkspace,
} from './packet-persistence.ts';
import { generatePacketProposals } from './packet-selection.ts';
import {
  getTerritoryWorkspace,
  replaceTerritoryFromImport,
  saveApartmentSiteConfiguration,
} from './territory-persistence.ts';

function withDatabase(run: (filename: string) => void): void {
  const directory = mkdtempSync(path.join(tmpdir(), 'streetlight-finalization-'));
  const filename = path.join(directory, 'streetlight.db');
  const database = openDatabase(filename);
  migrateDatabase(database);
  seedDatabase(database);
  database.close();
  try {
    withTemeculaWorkspace(() => run(filename));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function preparePacketGraph(filename: string, includeApartment = false): void {
  const workspace = getTerritoryWorkspace(filename);
  const segments = ['A', 'B', 'C', 'D'].map((suffix, index) => ({
    id: `packet-${suffix.toLowerCase()}`,
    sourceSegmentId: `source-${suffix.toLowerCase()}`,
    roadGroupId: 'group-packet',
    roadClass: 'residential',
    streetName: 'Packet Road',
    geometry: {
      type: 'LineString' as const,
      coordinates: [
        [-117.1169 + index * 0.0001, 33.5429 + index * 0.0001],
        [-117.1168 + index * 0.0001, 33.543 + index * 0.0001],
      ] as [number, number][],
    },
    estimatedHomes: 8,
    activationKind: 'automatic' as const,
    addresses: [
      {
        number: String(10 + index * 10),
        street: 'Packet Road',
        locality: 'Temecula',
        postcode: '92591',
        position: [-117.1169 + index * 0.0001, 33.5429 + index * 0.0001] as [number, number],
      },
    ],
  }));
  const imported: ImportedTerritoryInput = {
    release: '2026-10-21.0',
    center: workspace.center,
    radiusMiles: workspace.radiusMiles,
    completedAt: '2026-07-28T12:00:00.000Z',
    normalizerVersion: 12,
    buildingMode: 'overture_fema',
    mapBuildings: [
      {
        source: 'overture',
        sourceId: 'building-generation-one',
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [-117.117, 33.5429],
              [-117.1169, 33.5429],
              [-117.1169, 33.543],
              [-117.117, 33.5429],
            ],
          ],
        },
        fema: null,
      },
    ],
    quality: {
      totalAddresses: segments.length,
      assignedAddresses: segments.length,
      spatiallyAssignedAddresses: 0,
      inferredRoads: 0,
      unmatchedAddresses: 0,
      unresolvedClusters: 0,
      totalResidentialBuildings: 0,
      fallbackBuildings: 0,
      unmatchedResidentialBuildings: 0,
      populatedUnnamedRoads: 0,
      buildingAddressDisagreements: 0,
      warnings: [],
    },
    segments,
    apartmentSites: includeApartment
      ? [
          {
            id: 'apartment-one',
            sourceId: 'building-one',
            name: null,
            address: '100 Apartment Way, Temecula CA 92591',
            position: [-117.11685, 33.54295],
            boundary: null,
            groupingKind: 'ungrouped',
            members: [
              {
                id: 'apartment-one',
                sourceId: 'building-one',
                address: '100 Apartment Way, Temecula CA 92591',
                position: [-117.11685, 33.54295],
                geometry: null,
                apartmentBuilding: true,
                distinctUnits: 24,
              },
            ],
          },
        ]
      : [],
  };
  replaceTerritoryFromImport(
    {
      originAddress: workspace.originAddress,
      center: workspace.center,
      radiusMiles: workspace.radiusMiles,
      boundaryShape: workspace.boundaryShape,
      activatedSegmentIds: [],
      excludedSegmentIds: [],
    },
    imported,
    { filename },
  );
  if (includeApartment) {
    saveApartmentSiteConfiguration(
      {
        id: 'apartment-one',
        name: 'Apartment One',
        address: '100 Apartment Way, Temecula CA 92591',
        addressConfirmed: true,
        tractCount: 24,
        accessStatus: 'restricted',
        groupingConfirmed: true,
        includedInPackets: true,
      },
      filename,
    );
  }
  for (const segment of segments)
    insertCoverageCompletionFixture(segment.id, '2025-01-01', filename);
}

test('configured apartment sites finalize and reserve as separate atomic packets', () => {
  withDatabase((filename) => {
    preparePacketGraph(filename, true);
    const input = reviewedInput(filename);
    const reviewed = generatePacketProposals({
      ...getPacketGenerationWorkspace(filename, '2026-07-28'),
      requests: input.requests,
    });
    assert.equal(reviewed.proposals.length, 1);
    assert.equal(reviewed.proposals[0].kind, 'apartment');

    const finalized = finalizePacketBatch(input, {
      filename,
      now: new Date('2026-07-28T19:30:00.000Z'),
      asOf: '2026-07-28',
      apartmentsEnabled: true,
    });
    assert.equal(finalized.packetCount, 1);
    assert.equal(finalized.packets[0].apartmentId, 'apartment-one');
    assert.equal(finalized.packets[0].accessStatus, 'restricted');

    const database = openDatabase(filename);
    try {
      assert.equal(
        (
          database.prepare('SELECT COUNT(*) AS count FROM packet_apartment_complexes').get() as {
            count: number;
          }
        ).count,
        1,
      );
    } finally {
      database.close();
    }
    assert.equal(
      getPacketGenerationWorkspace(filename, '2026-07-28').apartmentComplexes[0].reserved,
      true,
    );
    const apartmentDownload = getPacketDownloadSelection('newest', filename).packets[0];
    assert.equal(apartmentDownload.kind, 'apartment');
    assert.equal(apartmentDownload.apartmentId, 'apartment-one');
    assert.equal(apartmentDownload.accessStatus, 'restricted');
    assert.deepEqual(apartmentDownload.segments, []);
  });
});

test('MVP finalization rejects a stale apartment proposal without mutation', () => {
  withDatabase((filename) => {
    preparePacketGraph(filename, true);

    assert.throws(
      () =>
        finalizePacketBatch(reviewedInput(filename), {
          filename,
          now: new Date('2026-07-28T19:30:00.000Z'),
          asOf: '2026-07-28',
        }),
      /Packet proposals changed/,
    );
  });
});

function reviewedInput(filename: string, targetHomes = 16): PacketFinalizationInput {
  const requests = [{ quantity: 1, targetHomes }];
  const result = generatePacketProposals({
    ...getPacketGenerationWorkspace(filename, '2026-07-28'),
    requests,
  });
  return {
    requests,
    proposalFingerprint: packetProposalFingerprint(result.proposals),
    proposalIndexes: result.proposals.map((_, index) => index),
    customName: '  Summer Outreach  ',
  };
}

test('finalization stores the reviewed packet and reserves every segment atomically', () => {
  withDatabase((filename) => {
    preparePacketGraph(filename);
    const finalized = finalizePacketBatch(reviewedInput(filename), {
      filename,
      now: new Date('2026-07-28T19:30:00.000Z'),
      asOf: '2026-07-28',
    });

    assert.equal(finalized.name, 'Summer Outreach');
    assert.equal(finalized.packetCount, 1);
    assert.equal(finalized.estimatedHomes, 16);
    assert.match(finalized.packets[0].code, /^SL-20260728-[A-Z0-9]{6}-001$/);
    assert.deepEqual(getCoverageWorkspace(filename, '2026-07-28').latestBatch, {
      id: finalized.id,
      name: 'Summer Outreach',
      packetCount: 1,
      estimatedHomes: 16,
    });

    const database = openDatabase(filename);
    try {
      assert.deepEqual(
        {
          ...(database
            .prepare(
              `SELECT b.status AS batch_status, b.import_generation, p.status AS packet_status,
              p.sequence_number,
              p.start_longitude, p.start_latitude, COUNT(ps.street_segment_id) AS segment_count
            FROM batches b
            JOIN packets p ON p.batch_id = b.id
            JOIN packet_segments ps ON ps.packet_id = p.id
            GROUP BY b.id, p.id`,
            )
            .get() as object),
        },
        {
          batch_status: 'finalized',
          import_generation: 1,
          packet_status: 'active',
          sequence_number: 0,
          start_longitude: finalized.packets[0].start.position[0],
          start_latitude: finalized.packets[0].start.position[1],
          segment_count: 2,
        },
      );
    } finally {
      database.close();
    }

    const next = generatePacketProposals({
      ...getPacketGenerationWorkspace(filename, '2026-07-28'),
      requests: [{ quantity: 1, targetHomes: 16 }],
    });
    assert.equal(
      next.proposals[0].segments.some(({ id }) =>
        finalized.packets[0].segments.some((segment) => segment.id === id),
      ),
      false,
    );
  });
});

test('repeated or stale finalization creates no second or partial batch', () => {
  withDatabase((filename) => {
    preparePacketGraph(filename);
    const input = reviewedInput(filename);
    finalizePacketBatch(input, {
      filename,
      now: new Date('2026-07-28T19:30:00.000Z'),
      asOf: '2026-07-28',
    });

    assert.throws(
      () =>
        finalizePacketBatch(input, {
          filename,
          now: new Date('2026-07-28T19:31:00.000Z'),
          asOf: '2026-07-28',
        }),
      /Packet proposals changed/,
    );

    const database = openDatabase(filename);
    try {
      assert.deepEqual(
        ['batches', 'packets', 'packet_segments'].map(
          (table) =>
            (
              database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
                count: number;
              }
            ).count,
        ),
        [1, 1, 2],
      );
    } finally {
      database.close();
    }
  });
});

test('download scopes return the newest complete batch or all active packets oldest first', () => {
  withDatabase((filename) => {
    preparePacketGraph(filename);
    const first = finalizePacketBatch(reviewedInput(filename), {
      filename,
      now: new Date('2026-07-28T19:30:00.000Z'),
      asOf: '2026-07-28',
    });
    const second = finalizePacketBatch(
      { ...reviewedInput(filename), customName: null },
      {
        filename,
        now: new Date('2026-07-28T20:30:00.000Z'),
        asOf: '2026-07-28',
      },
    );

    const newest = getPacketDownloadSelection('newest', filename);
    const active = getPacketDownloadSelection('active', filename);

    assert.equal(second.name, 'Outreach batch - July 28, 2026, 1:30 PM');
    assert.deepEqual(
      newest.packets.map(({ code }) => code),
      second.packets.map(({ code }) => code),
    );
    assert.deepEqual(
      active.packets.map(({ code }) => code),
      [...first.packets, ...second.packets].map(({ code }) => code),
    );
    assert.deepEqual(
      newest.packets.map(({ importGeneration }) => importGeneration),
      [1],
    );
    assert.deepEqual(
      newest.mapGenerations.map((generation) => ({
        importGeneration: generation.importGeneration,
        buildingIds: generation.buildings.map(({ sourceId }) => sourceId),
        houseNumbers: generation.houseNumbers.map(({ number }) => number),
        networkCount: generation.networkSegments.length,
      })),
      [
        {
          importGeneration: 1,
          buildingIds: ['building-generation-one'],
          houseNumbers: ['10', '20', '30', '40'],
          networkCount: 4,
        },
      ],
    );

    const database = openDatabase(filename);
    database
      .prepare(
        `UPDATE territories SET import_generation = 2
        WHERE id = 'territory-temecula-pilot'`,
      )
      .run();
    database
      .prepare(
        `INSERT INTO map_buildings
          (church_id, territory_id, import_generation, source, source_feature_id,
            geometry_geojson, overture_release, retrieved_at)
        VALUES ('church-temecula-pilot', 'territory-temecula-pilot', 2, 'overture',
          'building-generation-two',
          '{"type":"Polygon","coordinates":[[[-117.117,33.5429],[-117.1169,33.5429],[-117.1169,33.543],[-117.117,33.5429]]]}',
          '2026-06-17.0', '2026-07-29T00:00:00.000Z')`,
      )
      .run();
    database.close();

    assert.deepEqual(
      getPacketDownloadSelection('newest', filename).mapGenerations.map((generation) => ({
        importGeneration: generation.importGeneration,
        buildingIds: generation.buildings.map(({ sourceId }) => sourceId),
      })),
      [{ importGeneration: 1, buildingIds: ['building-generation-one'] }],
    );
  });
});

test('finalizing new packets leaves legacy packet codes unchanged and downloadable', () => {
  withDatabase((filename) => {
    preparePacketGraph(filename);
    const options = { filename, now: new Date('2026-07-28T19:30:00.000Z'), asOf: '2026-07-28' };
    const legacy = finalizePacketBatch(reviewedInput(filename), options);
    const database = openDatabase(filename);
    database
      .prepare("UPDATE packets SET packet_code = 'TEM-20260728-ABC123-001' WHERE id = ?")
      .run(legacy.packets[0].id);
    database.close();

    const added = finalizePacketBatch(reviewedInput(filename), {
      ...options,
      now: new Date('2026-07-28T20:30:00.000Z'),
    });

    assert.match(added.packets[0].code, /^SL-20260728-[A-Z0-9]{6}-001$/);
    assert.deepEqual(
      getPacketDownloadSelection('active', filename).packets.map(({ code }) => code),
      ['TEM-20260728-ABC123-001', added.packets[0].code],
    );
  });
});

test('packet maps include persisted FEMA row gaps for their recorded generation', () => {
  withDatabase((filename) => {
    preparePacketGraph(filename);
    finalizePacketBatch(reviewedInput(filename), {
      filename,
      now: new Date('2026-07-28T19:30:00.000Z'),
      asOf: '2026-07-28',
    });
    const database = openDatabase(filename);
    try {
      database.exec(`
        UPDATE territories SET import_generation = 9;
        UPDATE street_segments SET import_generation = 9;
        UPDATE map_buildings SET import_generation = 9;
        UPDATE batches SET import_generation = 9;
        INSERT INTO map_buildings
          (church_id, territory_id, import_generation, source, source_feature_id,
            geometry_geojson, overture_release, retrieved_at, fema_address_source_id,
            fema_distance_meters, fema_occupancy, fema_outbuilding, fema_source)
        VALUES
          ('church-temecula-pilot', 'territory-temecula-pilot', 9, 'fema',
            'persisted-row-gap',
            '{"type":"Polygon","coordinates":[[[-117.117,33.5429],[-117.1169,33.5429],[-117.1169,33.543],[-117.117,33.5429]]]}',
            '2026-06-17.0', '2026-07-29T00:00:00.000Z', 'address-row-gap', 0,
            'Single Family Dwelling', 0, 'FEMA USA Structures');
      `);
    } finally {
      database.close();
    }

    const generation = getPacketDownloadSelection('newest', filename).mapGenerations[0];
    assert.equal(generation.importGeneration, 9);
    assert.ok(generation.buildings.some(({ sourceId }) => sourceId === 'persisted-row-gap'));
    assert.equal(generation.buildings.filter(({ source }) => source === 'fema').length, 1);
  });
});
