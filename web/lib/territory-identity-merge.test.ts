import assert from 'node:assert/strict';
import test from 'node:test';
import type { Position } from './territory-geometry.ts';
import {
  mergeTerritoryImport,
  TerritoryIdentityConflictError,
  type TerritorySegmentVersion,
} from './territory-identity-merge.ts';

const A: Position = [-117.12, 33.54];
const D: Position = [-117.11, 33.547];
/** A point part of the way along the straight road A-D, rounded the way an import rounds it. */
const at = (amount: number): Position => [
  A[0] + amount * (D[0] - A[0]),
  A[1] + amount * (D[1] - A[1]),
];

function section(
  source: string,
  index: number,
  coordinates: Position[],
  overrides: Partial<TerritorySegmentVersion> = {},
): TerritorySegmentVersion {
  return {
    id: `overture:${source}:${index}`,
    sourceSegmentId: source,
    roadGroupId: `road-group:${source}`,
    roadClass: 'residential',
    streetName: 'Sample Road',
    geometry: { type: 'LineString', coordinates },
    estimatedHomes: 10,
    activationKind: 'automatic',
    addresses: [],
    ...overrides,
  };
}

function merge(
  current: TerritorySegmentVersion[],
  imported: TerritorySegmentVersion[],
  options: {
    protect?: string[];
    exclude?: string[];
    archived?: TerritorySegmentVersion[];
  } = {},
) {
  const result = mergeTerritoryImport({
    current,
    imported,
    protectedIds: new Set(options.protect),
    excludedIds: new Set(options.exclude),
    archived: options.archived ?? [],
    generation: 7,
  });
  return {
    ...result,
    byId: new Map(result.segments.map((segment) => [segment.id, segment])),
    ids: result.segments.map(({ id }) => id).sort(),
  };
}

test('without saved outreach an import replaces every street as before', () => {
  const imported = [section('s', 0, [A, at(0.5)]), section('s', 1, [at(0.5), D])];
  const result = merge([section('s', 0, [A, D])], imported);
  assert.deepEqual(result.segments, imported);
});

test('a split keeps the protected section instead of handing its ID to one part', () => {
  const saved = section('s', 0, [A, D], { estimatedHomes: 100 });
  const result = merge([saved], [section('s', 0, [A, at(0.49)]), section('s', 1, [at(0.49), D])], {
    protect: [saved.id],
  });
  assert.deepEqual(result.segments, [saved]);
});

test('an earlier split does not shift protection to a renumbered neighbor', () => {
  const B = at(0.5);
  const C: Position = [B[0], B[1] + 0.004];
  const current = [section('s', 0, [A, B]), section('s', 1, [B, C], { estimatedHomes: 30 })];
  const result = merge(
    current,
    [
      section('s', 0, [A, at(0.2)]),
      section('s', 1, [at(0.2), B]),
      section('s', 2, [B, C], { estimatedHomes: 31 }),
    ],
    { protect: ['overture:s:1'] },
  );
  // The unchanged section keeps its ID and takes fresh data; the new middle part gets a new ID.
  assert.deepEqual(result.ids, ['overture:s:0', 'overture:s:1', 'overture:s:1@7']);
  assert.deepEqual(result.byId.get('overture:s:1')?.geometry.coordinates, [B, C]);
  assert.equal(result.byId.get('overture:s:1')?.estimatedHomes, 31);
  assert.deepEqual(result.byId.get('overture:s:1@7')?.geometry.coordinates, [at(0.2), B]);
});

test('a merge keeps the protected section and the sibling needed to avoid a gap', () => {
  const current = [section('s', 0, [A, at(0.3)]), section('s', 1, [at(0.3), D])];
  const result = merge(current, [section('s', 0, [A, D])], { protect: ['overture:s:1'] });
  assert.deepEqual(result.segments, current);
});

test('exact splits and merges are recognized across renumbered sources in either direction', () => {
  const saved = section('old', 0, [A, D]);
  const split = merge(
    [saved],
    [section('new-a', 0, [at(0.4), A]), section('new-b', 0, [D, at(0.4)])],
    { protect: [saved.id] },
  );
  assert.deepEqual(split.segments, [saved]);

  const current = [section('left', 0, [A, at(0.4)]), section('right', 0, [at(0.4), D])];
  const merged = merge(current, [section('new', 0, [A, D])], { protect: ['overture:left:0'] });
  assert.deepEqual(merged.segments, current);
});

test('moved split points keep every saved piece they touch and leave the rest fresh', () => {
  const current = [
    section('s', 0, [A, at(0.25)]),
    section('s', 1, [at(0.25), at(0.5)]),
    section('s', 2, [at(0.5), D]),
  ];
  const result = merge(
    current,
    [
      section('s', 0, [A, at(0.3)]),
      section('s', 1, [at(0.3), at(0.5)]),
      section('s', 2, [at(0.5), D], { estimatedHomes: 44 }),
    ],
    { protect: ['overture:s:0'] },
  );
  assert.deepEqual(result.ids, ['overture:s:0', 'overture:s:1', 'overture:s:2']);
  assert.equal(result.byId.get('overture:s:0'), current[0]);
  assert.equal(result.byId.get('overture:s:1'), current[1]);
  assert.equal(result.byId.get('overture:s:2')?.estimatedHomes, 44);
});

test('crossing, touching, and nearby parallel streets are never treated as the same road', () => {
  const saved = section('s', 0, [A, D]);
  const middle = at(0.5);
  const neighbors = [
    section('cross', 0, [[middle[0], middle[1] - 0.002], middle, [middle[0], middle[1] + 0.002]]),
    section('continuation', 0, [D, [D[0] + 0.01, D[1]]]),
    section('parallel', 0, [
      [A[0], A[1] + 0.00002],
      [D[0], D[1] + 0.00002],
    ]),
  ];
  const result = merge(
    [saved],
    [section('s', 0, [A, at(0.5)]), section('s', 1, [at(0.5), D]), ...neighbors],
    { protect: [saved.id] },
  );
  assert.deepEqual(result.segments, [...neighbors, saved]);
});

test('a redrawn protected road keeps its whole saved source and duplicates nothing', () => {
  const current = [section('s', 0, [A, at(0.5)]), section('s', 1, [at(0.5), D])];
  const nudged: Position = [at(0.5)[0], at(0.5)[1] + 0.00003];
  const result = merge(current, [section('s', 0, [A, nudged]), section('s', 1, [nudged, D])], {
    protect: ['overture:s:0'],
  });
  assert.deepEqual(result.segments, current);
});

test('a new section beyond an unchanged road is added while the split road is kept', () => {
  const E: Position = [D[0], D[1] + 0.005];
  const saved = section('s', 0, [A, D]);
  const extension = section('s', 2, [D, E]);
  const result = merge(
    [saved],
    [section('s', 0, [A, at(0.5)]), section('s', 1, [at(0.5), D]), extension],
    { protect: [saved.id] },
  );
  assert.deepEqual(result.segments, [extension, saved]);
});

test('a protected road missing from the import stays, and unprotected roads are removed', () => {
  const saved = section('gone', 0, [A, D]);
  const result = merge([saved, section('other', 0, [D, [D[0] + 0.01, D[1]]])], [], {
    protect: [saved.id],
  });
  assert.deepEqual(result.segments, [saved]);
});

test('a redrawn road returning under another source stops as ambiguous', () => {
  const home = {
    number: '12',
    street: 'Sample Road',
    locality: null,
    postcode: null,
    position: at(0.5),
  };
  const saved = section('old', 0, [A, D], { addresses: [home] });
  const bend: Position = [at(0.5)[0], at(0.5)[1] + 0.00003];
  const start: Position = [A[0], A[1] + 0.00001];
  const isConflict = (error: unknown) =>
    error instanceof TerritoryIdentityConflictError &&
    error.name === 'TerritoryIdentityConflictError';
  for (const replacement of [
    section('new', 0, [A, bend, D]),
    section('new', 0, [start, bend], { streetName: 'Renamed Road', addresses: [home] }),
  ]) {
    assert.throws(() => merge([saved], [replacement], { protect: [saved.id] }), isConflict);
  }
  // The original source survives in part, but a home moved to a source never seen before.
  assert.throws(
    () =>
      merge(
        [saved],
        [section('old', 0, [A, bend]), section('new', 0, [start, bend], { addresses: [home] })],
        { protect: [saved.id] },
      ),
    isConflict,
  );
});

test('a protected ID with no current row is not reused and returns to its exact street', () => {
  const archived = section('s', 0, [A, at(0.5)]);
  const result = merge([], [section('s', 0, [at(0.5), D]), section('s', 1, [A, at(0.5)])], {
    protect: [archived.id],
    archived: [archived],
  });
  assert.deepEqual(result.byId.get('overture:s:0')?.geometry, archived.geometry);
  assert.deepEqual(result.ids, ['overture:s:0', 'overture:s:0@7']);
});

test('an imported ID that collides with a reserved replacement ID stops the merge', () => {
  const saved = section('s', 0, [A, at(0.5)]);
  assert.throws(
    () =>
      merge(
        [saved],
        [
          section('s', 1, [A, at(0.5)]),
          section('s', 0, [at(0.5), D]),
          section('s', 2, [D, A], { id: 'overture:s:0@7' }),
        ],
        { protect: [saved.id] },
      ),
    TerritoryIdentityConflictError,
  );
});

test('exclusions follow exact geometry only', () => {
  const current = [section('s', 0, [A, at(0.5)]), section('s', 1, [at(0.5), D])];
  const renumbered = merge(
    current,
    [
      section('s', 0, [A, at(0.2)]),
      section('s', 1, [at(0.2), at(0.5)]),
      section('s', 2, [at(0.5), D]),
    ],
    { exclude: ['overture:s:0', 'overture:s:1'] },
  );
  assert.deepEqual([...renumbered.excludedIds], ['overture:s:1']);
  assert.deepEqual(renumbered.byId.get('overture:s:1')?.geometry.coordinates, [at(0.5), D]);
});

test('a manual section stays exact without activating its siblings', () => {
  const current = [
    section('s', 0, [A, at(0.5)], { activationKind: 'manual' }),
    section('s', 1, [at(0.5), D], { activationKind: 'hidden' }),
  ];
  const hidden = { activationKind: 'hidden' } as const;
  const renumbered = merge(
    current,
    [section('s', 0, [at(0.5), D], hidden), section('s', 1, [A, at(0.5)], hidden)],
    { protect: ['overture:s:0'] },
  );
  assert.equal(renumbered.byId.get('overture:s:0')?.activationKind, 'manual');
  assert.deepEqual(
    renumbered.segments.filter(({ activationKind }) => activationKind !== 'hidden').length,
    1,
  );
  const merged = merge(current, [section('s', 0, [A, D], hidden)], { protect: ['overture:s:0'] });
  assert.deepEqual(merged.segments, current);
});
