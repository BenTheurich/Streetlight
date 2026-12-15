import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  buildImporterArguments,
  parseOvertureImportOutput,
  readImporterProcess,
} from './overture-import.ts';

const requestedCenter: [number, number] = [-117.1274, 33.5107];
const validOutput = JSON.parse(
  readFileSync(
    new URL('../importer/fixtures/import-process-contract-v12.json', import.meta.url),
    'utf8',
  ),
);
const { schemaVersion: _schemaVersion, ...parsedOutput } = validOutput;

function outputProcess(value: unknown) {
  return spawn(process.execPath, [
    '-e',
    `process.stdout.write(${JSON.stringify(JSON.stringify(value))})`,
  ]);
}

test('builds stable importer arguments', () => {
  assert.deepEqual(buildImporterArguments([-117.1274, 33.5107], 1), [
    '--longitude',
    '-117.1274',
    '--latitude',
    '33.5107',
    '--radius-miles',
    '1',
  ]);
});

test('rejects invalid importer arguments before starting Python', () => {
  assert.throws(() => buildImporterArguments([Number.NaN, 33.5107], 1), /center/i);
  assert.throws(() => buildImporterArguments([-117.1274, 33.5107], 0), /radius/i);
});

test('accepts the shared contract and returns its release without the boundary schema', () => {
  assert.deepEqual(parseOvertureImportOutput(JSON.stringify(validOutput)), parsedOutput);
});

test('accepts later releases and compatible schemas and returns the actual release', () => {
  for (const [release, schemaVersion] of [
    ['2026-10-21.1', '2.0.0'],
    ['2026-11-18.0', '2.1.3'],
    ['2028-02-29.12', '2.10.0'],
  ]) {
    const output = JSON.stringify({ ...validOutput, release, schemaVersion });
    assert.equal(parseOvertureImportOutput(output).release, release);
  }
});

test('rejects unsupported releases and schemas', () => {
  const { schemaVersion: _omitted, ...withoutSchema } = validOutput;
  const values: unknown[] = [withoutSchema];
  for (const release of [
    null,
    '2026-10-20.9',
    '2026-11-31.0',
    '2027-02-29.0',
    '2026-13-01.0',
    '2026-11-18',
    '2026-11-18.01',
    '2026-11-18.0-beta',
    ' 2026-11-18.0',
    '2026-11-18.0\n',
  ]) {
    values.push({ ...validOutput, release });
  }
  for (const schemaVersion of [
    null,
    2,
    'v2.0.0',
    '1.18.0',
    '3.0.0',
    '2.0',
    '2.0.0-rc1',
    '2.01.0',
  ]) {
    values.push({ ...validOutput, schemaVersion });
  }
  for (const value of values) {
    assert.throws(() => parseOvertureImportOutput(JSON.stringify(value)), {
      code: 'invalid_output',
    });
  }
});

test('accepts the shared Python contract through the process reader', async () => {
  assert.deepEqual(
    await readImporterProcess(outputProcess(validOutput), requestedCenter, 1),
    parsedOutput,
  );
});

test('rejects malformed apartment sites and legacy complex payloads', () => {
  const site = validOutput.apartmentSites[0];
  const member = site.members[0];
  const duplicateMember = { ...site.members[1], id: member.id };
  const { apartmentSites: _apartmentSites, ...withoutSites } = validOutput;

  for (const value of [
    { ...withoutSites, apartmentComplexes: [] },
    { ...validOutput, apartmentSites: [{ ...site, members: [] }] },
    { ...validOutput, apartmentSites: [{ ...site, groupingKind: 'clustered' }] },
    { ...validOutput, apartmentSites: [{ ...site, members: [member, duplicateMember] }] },
    {
      ...validOutput,
      apartmentSites: [
        {
          ...site,
          members: [{ ...member, geometry: { type: 'Point', coordinates: member.position } }],
        },
      ],
    },
    { ...validOutput, apartmentSites: [{ ...site, extra: true }] },
  ]) {
    assert.throws(() => parseOvertureImportOutput(JSON.stringify(value)), /import output/i);
  }
});

test('rejects guessed or invalid display buildings', () => {
  for (const value of [
    { ...validOutput, buildingMode: 'automatic' },
    { ...validOutput, mapBuildings: [{ ...validOutput.mapBuildings[0], source: 'guessed' }] },
    { ...validOutput, mapBuildings: [{ ...validOutput.mapBuildings[0], sourceId: '' }] },
    {
      ...validOutput,
      mapBuildings: [
        {
          ...validOutput.mapBuildings[0],
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [-181, 33],
                [-181, 34],
                [-181, 33],
              ],
            ],
          },
        },
      ],
    },
    {
      ...validOutput,
      mapBuildings: [
        {
          ...validOutput.mapBuildings[0],
          fema: { ...validOutput.mapBuildings[0].fema, distanceMeters: 10.01 },
        },
      ],
    },
    {
      ...validOutput,
      mapBuildings: [{ ...validOutput.mapBuildings[0], fema: null }],
    },
  ]) {
    assert.throws(() => parseOvertureImportOutput(JSON.stringify(value)), /import output/i);
  }
});

test('rejects malformed JSON and every invalid import field', () => {
  assert.throws(() => parseOvertureImportOutput('not json'), /import output/i);
  const address = validOutput.segments[0].addresses[0];
  const { addresses: _addresses, ...withoutAddresses } = validOutput.segments[0];

  const invalidValues: unknown[] = [
    { ...validOutput, release: 'wrong' },
    { ...validOutput, release: '2026-08-19.0' },
    { ...validOutput, center: [Number.NaN, 33.5107] },
    { ...validOutput, center: [-181, 33.5107] },
    { ...validOutput, radiusMiles: 0 },
    { ...validOutput, completedAt: 'yesterday' },
    { ...validOutput, normalizerVersion: 1 },
    { ...validOutput, normalizerVersion: 2.5 },
    { ...validOutput, quality: { ...validOutput.quality, totalAddresses: -1 } },
    { ...validOutput, quality: { ...validOutput.quality, assignedAddresses: 10.5 } },
    { ...validOutput, quality: { ...validOutput.quality, unmatchedAddresses: 1 } },
    { ...validOutput, quality: { ...validOutput.quality, unresolvedClusters: -1 } },
    { ...validOutput, quality: { ...validOutput.quality, extra: 1 } },
    { ...validOutput, segments: [] },
    {
      ...validOutput,
      segments: [validOutput.segments[0], { ...validOutput.segments[0] }],
    },
    {
      ...validOutput,
      segments: [{ ...validOutput.segments[0], id: '' }],
    },
    {
      ...validOutput,
      segments: [{ ...validOutput.segments[0], sourceSegmentId: '' }],
    },
    {
      ...validOutput,
      segments: [{ ...validOutput.segments[0], roadClass: '' }],
    },
    {
      ...validOutput,
      segments: [{ ...validOutput.segments[0], roadGroupId: '' }],
    },
    {
      ...validOutput,
      segments: [{ ...validOutput.segments[0], activationKind: 'manual' }],
    },
    {
      ...validOutput,
      segments: [{ ...validOutput.segments[0], streetName: '  ' }],
    },
    {
      ...validOutput,
      segments: [{ ...validOutput.segments[0], estimatedHomes: -1 }],
    },
    {
      ...validOutput,
      segments: [{ ...validOutput.segments[0], estimatedHomes: 1.5 }],
    },
    {
      ...validOutput,
      segments: [{ ...validOutput.segments[0], estimatedHomes: 101 }],
    },
    {
      ...validOutput,
      segments: [withoutAddresses],
    },
    {
      ...validOutput,
      segments: [{ ...validOutput.segments[0], addresses: [{ ...address, extra: true }] }],
    },
    {
      ...validOutput,
      segments: [
        {
          ...validOutput.segments[0],
          addresses: [{ ...address, position: [-181, 33.5] }],
        },
      ],
    },
    {
      ...validOutput,
      segments: [{ ...validOutput.segments[0], addresses: [{ ...address, street: '' }] }],
    },
    {
      ...validOutput,
      segments: [{ ...validOutput.segments[0], addresses: [{ ...address, number: 42 }] }],
    },
    {
      ...validOutput,
      segments: [{ ...validOutput.segments[0], addresses: [{ ...address, locality: 5 }] }],
    },
    {
      ...validOutput,
      segments: [{ ...validOutput.segments[0], addresses: [{ ...address, postcode: false }] }],
    },
    {
      ...validOutput,
      segments: [
        {
          ...validOutput.segments[0],
          geometry: { type: 'Polygon', coordinates: validOutput.segments[0].geometry.coordinates },
        },
      ],
    },
    {
      ...validOutput,
      segments: [
        {
          ...validOutput.segments[0],
          geometry: { type: 'LineString', coordinates: [[-117.13, 33.51]] },
        },
      ],
    },
    {
      ...validOutput,
      segments: [
        {
          ...validOutput.segments[0],
          geometry: {
            type: 'LineString',
            coordinates: [
              [-117.13, 33.51],
              [Number.POSITIVE_INFINITY, 33.51],
            ],
          },
        },
      ],
    },
    {
      ...validOutput,
      segments: [
        {
          ...validOutput.segments[0],
          geometry: {
            type: 'LineString',
            coordinates: [
              [-117.13, 33.51],
              [181, 91],
            ],
          },
        },
      ],
    },
  ];

  for (const value of invalidValues) {
    assert.throws(() => parseOvertureImportOutput(JSON.stringify(value)), /import output/i);
  }
});

test('rejects missing and extra import-quality fields', () => {
  const { quality: _quality, ...withoutQuality } = validOutput;
  const { normalizerVersion: _normalizerVersion, ...withoutVersion } = validOutput;

  for (const value of [
    withoutQuality,
    withoutVersion,
    { ...validOutput, extra: true },
    {
      ...validOutput,
      quality: {
        totalAddresses: 12,
        assignedAddresses: 10,
        inferredRoads: 1,
        unmatchedAddresses: 2,
      },
    },
  ]) {
    assert.throws(() => parseOvertureImportOutput(JSON.stringify(value)), /import output/i);
  }
});

test('classifies importer process failures without exposing stderr', async () => {
  for (const [marker, code] of [
    ['STREETLIGHT_ERROR:transient\n', 'transient'],
    ['STREETLIGHT_ERROR:incompatible\r\n', 'incompatible'],
    ['STREETLIGHT_ERROR:unavailable', 'unavailable'],
    ['STREETLIGHT_ERROR:private detail\n', 'unknown'],
    ['', 'unknown'],
  ]) {
    const stderr = `provider text\n${marker}`;
    const child = spawn(process.execPath, [
      '-e',
      `process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = 7`,
    ]);
    await assert.rejects(readImporterProcess(child, requestedCenter, 1), {
      name: 'OvertureImportError',
      code,
      message: 'Overture importer exited with code 7',
    });
  }
});

test('classifies an importer that cannot start', async () => {
  const child = spawn('streetlight-missing-python-executable');
  await assert.rejects(readImporterProcess(child, requestedCenter, 1), { code: 'start_failed' });
});

test('reports only valid source selections', async () => {
  const sources: unknown[] = [];
  const stderr = [
    'STREETLIGHT_SOURCE:2026-11-18.0:2.1.0',
    'STREETLIGHT_SOURCE:2026-11-18.0:v2.1.0',
    'STREETLIGHT_SOURCE:2026-08-19.0:2.0.0',
    'STREETLIGHT_SOURCE:2026-11-18.0:2.1.0:extra',
    'STREETLIGHT_SOURCE:private detail',
    '',
  ].join('\n');
  const output = { ...validOutput, release: '2026-11-18.0', schemaVersion: '2.1.0' };
  const child = spawn(process.execPath, [
    '-e',
    `process.stderr.write(${JSON.stringify(stderr)}); process.stdout.write(${JSON.stringify(
      JSON.stringify(output),
    )})`,
  ]);
  const imported = await readImporterProcess(
    child,
    requestedCenter,
    1,
    undefined,
    undefined,
    (source) => sources.push(source),
  );

  assert.deepEqual(sources, [{ release: '2026-11-18.0', schemaVersion: '2.1.0' }]);
  assert.equal(imported.release, '2026-11-18.0');
});

test('reports coarse importer stages without mixing them into the final payload', async () => {
  const stages: string[] = [];
  const child = spawn(process.execPath, [
    '-e',
    `process.stderr.write('STREETLIGHT_STAGE:downloading_buildings\\nSTREETLIGHT_STAGE:matching\\n'); process.stdout.write(${JSON.stringify(
      JSON.stringify(validOutput),
    )})`,
  ]);

  // Generous bound: Node can take over a second to start on a loaded machine.
  await readImporterProcess(child, requestedCenter, 1, 30_000, (stage) => stages.push(stage));

  assert.deepEqual(stages, ['downloading_buildings', 'matching']);
});
test('rejects invalid JSON from a successful real importer process', async () => {
  const child = spawn(process.execPath, ['-e', "process.stdout.write('not json')"]);

  await assert.rejects(readImporterProcess(child, requestedCenter, 1), /import output/i);
});

test('binds successful importer output to the requested center and radius', async () => {
  await assert.rejects(
    readImporterProcess(
      outputProcess({ ...validOutput, center: [-117, 33.5107] }),
      requestedCenter,
      1,
    ),
    /import request/i,
  );
  const withinTolerance = {
    ...validOutput,
    center: [requestedCenter[0] + 5e-10, requestedCenter[1] - 5e-10],
    radiusMiles: 1 + 5e-10,
  };

  assert.deepEqual(await readImporterProcess(outputProcess(withinTolerance), requestedCenter, 1), {
    ...parsedOutput,
    center: withinTolerance.center,
    radiusMiles: withinTolerance.radiusMiles,
  });
});

test('terminates and rejects a stalled importer process', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 200)']);

  await assert.rejects(readImporterProcess(child, requestedCenter, 1, 20), {
    code: 'timeout',
  });
  assert.equal(child.killed, true);
});
