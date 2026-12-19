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

const rounded = ([x, y]: Position): Position => [Number(x.toFixed(7)), Number(y.toFixed(7))];
const home = (
  number: string,
  position: Position,
  overrides: Partial<TerritorySegmentVersion['addresses'][number]> = {},
): TerritorySegmentVersion['addresses'][number] => ({
  number,
  street: 'Sample Road',
  locality: null,
  postcode: '92591',
  position,
  ...overrides,
});
const withHomes = (...addresses: TerritorySegmentVersion['addresses']) => ({
  addresses,
  estimatedHomes: addresses.length,
});

test('split points rounded to seven decimals never leave a duplicate beside a saved road', () => {
  const C = rounded(at(0.6));
  const E: Position = [D[0], D[1] + 0.005];
  for (const amount of [0.123, 0.3, 0.377]) {
    const B = rounded(at(amount));
    // One source split again, and both pieces returning under sources never seen before.
    for (const [first, second, last] of [
      ['s', 's', 't'],
      ['new-a', 'new-b', 'new-b'],
    ]) {
      const saved = section('s', 0, [A, C]);
      const neighbor = section('t', 0, [C, D, E]);
      const result = merge(
        [saved, neighbor],
        [section(first, 0, [A, B]), section(second, 1, [C, B]), section(last, 2, [C, D, E])],
        { protect: [saved.id] },
      );
      assert.deepEqual(
        result.segments.map(({ geometry }) => geometry),
        [neighbor.geometry, saved.geometry],
      );
    }
    // The replacement continues into the neighbor, so both saved sections stay.
    const current = [section('s', 0, [A, C]), section('t', 0, [C, D])];
    const result = merge(current, [section('s', 0, [A, B]), section('t', 0, [B, C, D])], {
      protect: ['overture:s:0'],
    });
    assert.deepEqual(result.segments, current);
  }
});

test('a public street split 10 cm off its saved line keeps its section and all five homes', () => {
  // Boylston Street, Boston, in an archived public holdout and the 2026-11-18.0 release.
  const boylston = (number: string, position: Position, postcode = '02215') =>
    home(number, position, { street: 'BOYLSTON STREET', locality: 'BOSTON', postcode });
  const named = { streetName: 'Boylston Street', roadClass: 'primary' };
  const tail: Position[] = [
    [-71.0893534, 42.3468567],
    [-71.0893134, 42.3468673],
    [-71.0892176, 42.3468925],
  ];
  const saved = section('old', 0, [[-71.0903784, 42.34658], [-71.0900931, 42.3466616], ...tail], {
    ...named,
    ...withHomes(
      boylston('1101', [-71.089794, 42.3471217]),
      boylston('1105', [-71.0899306, 42.3469387]),
      boylston('1107', [-71.089794, 42.3471217]),
      boylston('1140', [-71.0895029, 42.3465988]),
      boylston('1154', [-71.0899306, 42.3464387]),
    ),
  });
  const split: Position = [-71.0901404, 42.3466481];
  const imported = [
    section('new-a', 0, [[-71.0903784, 42.34658], split], { ...named, estimatedHomes: 0 }),
    section('new-b', 0, [split, ...tail], {
      ...named,
      ...withHomes(
        boylston('1101', [-71.0897934, 42.347113]),
        boylston('1105', [-71.08993, 42.34693]),
        boylston('1107', [-71.0897934, 42.347113]),
        boylston('1140', [-71.0895023, 42.3465901], '02115'),
        boylston('1154', [-71.08993, 42.34643], '02115'),
      ),
    }),
  ];
  const result = merge([saved], imported, { protect: [saved.id] });
  assert.deepEqual(result.segments, [saved]);
  // Nearly the same line is not exact geometry, so history never moves onto a refreshed section.
  const shifted = section('old', 0, [A, [D[0], D[1] + 0.000001]], { estimatedHomes: 99 });
  const whole = section('old', 0, [A, D]);
  assert.deepEqual(merge([whole], [shifted], { protect: [whole.id] }).segments, [whole]);
  assert.throws(
    () => merge([], [shifted], { protect: [whole.id], archived: [whole] }),
    TerritoryIdentityConflictError,
  );
});

test('a refreshed street that continues past a saved road is never silently cut short', () => {
  const E: Position = [D[0], D[1] + 0.005];
  const saved = section('s', 0, [A, D]);
  for (const source of ['s', 'new']) {
    for (const end of [E, [D[0], D[1] + 0.00003] as Position]) {
      assert.throws(
        () => merge([saved], [section(source, 0, [A, D, end])], { protect: [saved.id] }),
        TerritoryIdentityConflictError,
      );
    }
  }
  // A hidden section without homes is never assigned, so it stays whole beside the saved road.
  const path = section('path', 0, [A, D, E], { activationKind: 'hidden', estimatedHomes: 0 });
  assert.deepEqual(merge([saved], [path], { protect: [saved.id] }).segments, [path, saved]);
  // With the rest of the road already saved, both saved sections stay and nothing is lost.
  const current = [saved, section('s', 1, [D, E])];
  const result = merge(current, [section('s', 0, [A, D, E])], { protect: [saved.id] });
  assert.deepEqual(result.segments, current);
});

test('a redrawn section with the same ID, source road, and homes keeps its saved shape', () => {
  // The last 36 meters lead to a junction that the source moved about 12 meters sideways, or
  // pushed about 12 meters farther along the road. The far ends below are 46 and 60 meters away.
  const B = at(0.97);
  const sideways: Position = [D[0] - 0.00013, D[1]];
  const beyond = at(1.01);
  const homes = withHomes(home('10', at(0.2)), home('12', at(0.9)));
  const saved = section('s', 0, [A, B, D], homes);
  const refresh = (imported: TerritorySegmentVersion[]) =>
    merge([saved], imported, { protect: [saved.id] });
  const [other, elsewhere] = [{ street: 'Other Road' }, { postcode: '92592' }];
  for (const end of [sideways, beyond]) {
    const reordered = { ...homes, addresses: [...homes.addresses].reverse() };
    assert.deepEqual(refresh([section('s', 0, [A, B, end], reordered)]).segments, [saved]);
    // Anything less than all three leaves the replacement unclear, as before.
    for (const changed of [
      section('s', 1, [A, B, end], homes),
      section('other', 0, [A, B, end], { ...homes, id: saved.id }),
      section('s', 0, [A, B, end], withHomes(home('10', at(0.2)))),
      section('s', 0, [A, B, end], withHomes(home('10', at(0.2)), home('14', at(0.9)))),
      section('s', 0, [A, B, end], withHomes(home('10', at(0.2)), home('12', at(0.91)))),
      section('s', 0, [A, B, end], withHomes(home('10', at(0.2)), home('12', at(0.9), other))),
      section('s', 0, [A, B, end], withHomes(home('10', at(0.2)), home('12', at(0.9), elsewhere))),
      section('s', 0, [A, B, end], { ...homes, estimatedHomes: 3 }),
    ]) {
      assert.throws(() => refresh([changed]), TerritoryIdentityConflictError);
    }
  }
  // More than 25 meters from the saved line may be new road, so the refresh stops as before.
  for (const end of [[D[0] - 0.0005, D[1]] as Position, at(1.05)]) {
    assert.throws(
      () => refresh([section('s', 0, [A, B, end], homes)]),
      TerritoryIdentityConflictError,
    );
  }
  // Without listed homes nothing shows that the ID still names the same piece of road.
  const bare = section('s', 0, [A, B, D]);
  assert.throws(
    () => merge([bare], [section('s', 0, [A, B, sideways])], { protect: [bare.id] }),
    TerritoryIdentityConflictError,
  );
});

test('a split point that moved two meters keeps the neighbor that closes the gap', () => {
  const current = [section('s', 0, [A, at(0.5)]), section('s', 1, [at(0.5), D])];
  // The straight road A-D is about 1,210 meters long.
  for (const amount of [0.5 - 2 / 1210, 0.5 + 2 / 1210]) {
    const moved = rounded(at(amount));
    const result = merge(current, [section('s', 0, [A, moved]), section('s', 1, [moved, D])], {
      protect: ['overture:s:0'],
    });
    assert.deepEqual(result.segments, current);
  }
});

test('a redrawn road keeps its independent extension or stops when they cannot be separated', () => {
  const E: Position = [D[0], D[1] + 0.005];
  const bend: Position = [at(0.5)[0], at(0.5)[1] + 0.00003];
  const saved = section('s', 0, [A, D]);
  const extension = section('s', 1, [D, E]);
  const result = merge([saved], [section('s', 0, [A, bend, D]), extension], {
    protect: [saved.id],
  });
  assert.deepEqual(result.segments, [extension, saved]);
  for (const imported of [[section('s', 0, [A, bend, D, E])], [section('s', 0, [D, E])]]) {
    assert.throws(
      () => merge([saved], imported, { protect: [saved.id] }),
      TerritoryIdentityConflictError,
    );
  }
});

test('one saved ID recorded on different streets stops the merge', () => {
  const first = section('s', 0, [A, at(0.5)]);
  const second = section('s', 0, [at(0.5), D]);
  const options = { protect: [first.id] };
  assert.throws(
    () => merge([second], [second], { ...options, archived: [first] }),
    TerritoryIdentityConflictError,
  );
  assert.throws(
    () => merge([], [second], { ...options, archived: [first, second] }),
    TerritoryIdentityConflictError,
  );
  // The same path with an added point is still one street.
  const pointAdded = section('s', 0, [A, rounded(at(0.2)), at(0.5)]);
  const result = merge([first], [first], { ...options, archived: [pointAdded, first] });
  assert.deepEqual(result.segments, [first]);
});

test('an orphaned assignment stops when different sections now run along its street', () => {
  const orphan = section('gone', 0, [A, D]);
  const options = { protect: [orphan.id], archived: [orphan] };
  for (const imported of [
    [section('s', 0, [A, rounded(at(0.4))]), section('s', 1, [rounded(at(0.4)), D])],
    [section('s', 0, [A, D, [D[0], D[1] + 0.005]])],
  ]) {
    assert.throws(() => merge([], imported, options), TerritoryIdentityConflictError);
  }
  const elsewhere = section('s', 0, [D, [D[0], D[1] + 0.005]]);
  assert.deepEqual(merge([], [elsewhere], options).segments, [elsewhere]);
});

test('a home on a kept section is not counted again on a refreshed section', () => {
  const corner = home('12', at(0.9));
  const saved = section('s', 0, [A, D], withHomes(home('10', at(0.2)), corner));
  const E: Position = [D[0] + 0.01, D[1]];
  const halves = [section('s', 0, [A, at(0.5)]), section('s', 1, [at(0.5), D])];
  const neighbor = (address: TerritorySegmentVersion['addresses'][number], roadClass: string) =>
    section('next', 0, [D, E], { roadClass, addresses: [address], estimatedHomes: 1 });
  const refreshed = (
    address: TerritorySegmentVersion['addresses'][number],
    roadClass = 'residential',
    others: TerritorySegmentVersion[] = [],
  ) =>
    merge([saved, ...others], [...halves, neighbor(address, roadClass)], {
      protect: [saved.id],
    }).byId.get('overture:next:0');
  const moved: Position = [corner.position[0] + 0.00001, corner.position[1]];
  for (const address of [corner, home('12', moved), home('12', at(0.9), { postcode: null })]) {
    const next = refreshed(address);
    assert.deepEqual(next?.addresses, []);
    assert.equal(next?.estimatedHomes, 0);
    assert.equal(next?.activationKind, 'automatic');
  }
  assert.equal(refreshed(corner, 'tertiary')?.activationKind, 'hidden');
  // Neither position nor postcode proves that this is the same home.
  const unclear = home('12', moved, { postcode: '92592' });
  assert.throws(() => refreshed(unclear), TerritoryIdentityConflictError);
  const known = refreshed(unclear, 'residential', [neighbor(unclear, 'residential')]);
  assert.equal(known?.estimatedHomes, 1);
  assert.equal(refreshed(home('12', E, { postcode: '92592' }))?.estimatedHomes, 1);
});

test('homes moving from a redrawn road to newly drawn road of a known source are ambiguous', () => {
  const bend: Position = [at(0.5)[0], at(0.5)[1] + 0.00003];
  const E: Position = [D[0] + 0.01, D[1]];
  const moved = withHomes(home('12', [at(0.5)[0] + 0.00001, at(0.5)[1]]));
  const saved = section('s', 0, [A, D], withHomes(home('12', at(0.5))));
  const known = section('known', 0, [D, E]);
  for (const remaining of [[], [section('s', 0, [A, bend])]]) {
    assert.throws(
      () =>
        merge([saved, known], [...remaining, section('known', 0, [bend, D, E], moved)], {
          protect: [saved.id],
        }),
      TerritoryIdentityConflictError,
    );
  }
  const reassigned = merge([saved, known], [section('known', 0, [D, E], moved)], {
    protect: [saved.id],
  });
  assert.equal(reassigned.byId.get(known.id)?.estimatedHomes, 0);
});

test('reclassification never hides a section tied to saved outreach', () => {
  const saved = section('s', 0, [A, D]);
  const hidden = section('s', 4, [A, D], { activationKind: 'hidden' });
  const visible = merge([saved], [hidden], { protect: [saved.id] });
  assert.equal(visible.byId.get(saved.id)?.activationKind, 'automatic');
  const returned = merge([], [hidden], { protect: [saved.id], archived: [saved] });
  assert.equal(returned.byId.get(saved.id)?.activationKind, 'automatic');
  assert.equal(merge([saved], [hidden]).segments[0].activationKind, 'hidden');
});

test('abnormally long source lines are compared without filling the search grid', () => {
  const saved = section('s', 0, [A, D]);
  const world = section('world', 0, [
    [-179, -80],
    [179, 80],
  ]);
  const halves = [section('s', 0, [A, at(0.5)]), section('s', 1, [at(0.5), D])];
  const result = merge([saved, world], [world, ...halves], { protect: [saved.id, world.id] });
  assert.deepEqual(result.ids, [saved.id, world.id]);
});

const isIdentityConflict = (error: unknown) => error instanceof TerritoryIdentityConflictError;
/** Moves a line north. One degree is about 111,195 meters. */
const north = (coordinates: Position[], meters: number) =>
  coordinates.map(([x, y]): Position => rounded([x, y + meters / 111_195]));

test('a shifted road under a new source stops even without shared homes or ends', () => {
  // Homes estimated from buildings leave no addresses to compare.
  const saved = section('old', 0, [A, D]);
  const E: Position = [D[0] + 0.01, D[1]];
  const known = section('known', 0, [D, E]);
  for (const [current, imported] of [
    [[saved], [section('new', 0, north([A, D], 1))]],
    [[saved], [section('new', 0, north([D, A], -4), { streetName: 'Renamed Road' })]],
    // Split into pieces, or covering only part of the saved road.
    [
      [saved],
      [section('new-a', 0, north([A, at(0.5)], 1)), section('new-b', 0, north([at(0.5), D], 1))],
    ],
    [[saved], [section('new', 0, north([at(0.4), at(0.45)], 1))]],
    // The original source still holds one half, exactly or redrawn, but not the other.
    [[saved], [section('old', 0, [A, at(0.5)]), section('new', 0, north([at(0.5), D], 1))]],
    [
      [saved],
      [section('old', 0, north([A, at(0.5)], 1)), section('new', 0, north([at(0.5), D], 1))],
    ],
    // A source the region already has now runs along the saved road too.
    [[saved, known], [section('known', 0, [...north([A, D], 1), E])]],
  ]) {
    assert.throws(() => merge(current, imported, { protect: [saved.id] }), isIdentityConflict);
  }
});

test('roads near a redrawn saved road stay when they do not run along its missing part', () => {
  const saved = section('old', 0, [A, D]);
  const middle = at(0.5);
  // Meters along and across the straight road A-D, from a point on it.
  const scale = Math.cos((A[1] * Math.PI) / 180);
  const [dx, dy] = [(D[0] - A[0]) * scale, D[1] - A[1]];
  const length = Math.hypot(dx, dy);
  const from = ([x, y]: Position, along: number, across: number): Position => [
    x + (along * dx - across * dy) / length / 111_195 / scale,
    y + (along * dy + across * dx) / length / 111_195,
  ];
  const short = { streetName: 'Short Road' };
  for (const neighbor of [
    section('cross', 0, [from(middle, 0, -50), from(middle, 0, 50)]),
    section('skew', 0, [from(middle, -50, -30), from(middle, 50, 30)]),
    section('fork', 0, [middle, from(middle, 50, 30)]),
    section('stub', 0, [middle, from(middle, 0, 6)]),
    section('continuation', 0, [D, from(D, 6, 0)], short),
    section('parallel', 0, [from(A, 0, 8), from(D, 0, 8)]),
  ]) {
    const result = merge([saved], [neighbor], { protect: [saved.id] });
    assert.deepEqual(result.segments, [neighbor, saved], neighbor.sourceSegmentId);
  }
  // The saved road is still there under its own source, so a new road beside it is separate.
  const redrawn = section('old', 0, north([A, D], 1));
  const beside = section('beside', 0, [from(A, 0, -3), from(D, 0, -3)]);
  assert.deepEqual(merge([saved], [redrawn, beside], { protect: [saved.id] }).segments, [
    beside,
    saved,
  ]);
  // A road that already ran beside the saved one is not its replacement when redrawn.
  const moved = section('beside', 0, [from(A, 0, -3.5), from(D, 0, -3.5)]);
  assert.deepEqual(merge([saved, beside], [moved], { protect: [saved.id] }).segments, [
    moved,
    saved,
  ]);
  // A hidden section without homes is never assigned, so it cannot double saved outreach.
  const path = section('path', 0, north([A, D], 1), {
    activationKind: 'hidden',
    estimatedHomes: 0,
  });
  assert.deepEqual(merge([saved], [path], { protect: [saved.id] }).segments, [path, saved]);
});

test('a kept section that an earlier refresh hid becomes available again', () => {
  const hidden = { activationKind: 'hidden' } as const;
  const halves = [section('s', 0, [A, at(0.4)], hidden), section('s', 1, [at(0.4), D], hidden)];
  const saved = section('s', 0, [A, D], hidden);
  const split = merge([saved], halves, { protect: [saved.id], archived: [saved] });
  assert.deepEqual(split.segments, [{ ...saved, activationKind: 'automatic' }]);

  // A merge keeps the hidden sibling that closes the gap, but does not activate it.
  const merged = merge(halves, [saved], { protect: ['overture:s:0'] });
  assert.deepEqual(merged.segments, [{ ...halves[0], activationKind: 'automatic' }, halves[1]]);

  const manual = section('s', 0, [A, D], { activationKind: 'manual' });
  assert.deepEqual(merge([manual], halves, { protect: [manual.id] }).segments, [manual]);
});
