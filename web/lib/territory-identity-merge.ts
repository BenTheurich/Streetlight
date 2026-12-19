import type { ImportedTerritorySegment } from './overture-import.ts';
import type { LineString, Position } from './territory-geometry.ts';

// Overture segment IDs end in a position that shifts when a road is split differently, while
// reservations and coverage follow the ID. Here an ID may only ever stay on the exact geometry it
// already names. See the street data refresh rules under "Coverage model" in PRODUCT.md.

export type TerritorySegmentVersion = Omit<ImportedTerritorySegment, 'activationKind'> & {
  activationKind: ImportedTerritorySegment['activationKind'] | 'manual';
};

type SegmentIdentity = { id: string; sourceSegmentId: string; geometry: LineString };

type TerritoryIdentityMergeInput = {
  current: TerritorySegmentVersion[];
  imported: TerritorySegmentVersion[];
  /** IDs tied to packets, coverage, or an administrator's activation. */
  protectedIds: ReadonlySet<string>;
  excludedIds: ReadonlySet<string>;
  /** Every geometry recorded by a packet or coverage, oldest first. IDs may repeat. */
  archived: SegmentIdentity[];
  generation: number;
};

export class TerritoryIdentityConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TerritoryIdentityConflictError';
  }
}

// Meters. Source coordinates are rounded to 7 decimal places (about 1 cm), and a public release
// moved a split point 10 cm off the saved line. Parallel roads and paths are farther apart than
// this. It only decides which sections are kept, dropped, or rejected: history needs exact geometry.
const SAME_ROAD = 0.25;
/** How far a road may be redrawn under its own source ID before the replacement is unclear. */
const REDRAWN_ROAD = 5;
/**
 * How far a section proven to be the same street may lie from its saved line. Approved on
 * December 19, 2026, after a public release moved a junction 11.5 meters.
 */
const SAME_STREET_REDRAWN = 25;
/** Crossing, touching, or forking lines share less than this, beyond the tolerance itself. */
const MINIMUM_RUN = 3;
const NEGLIGIBLE_GAP = 1;
/** Edges within 15 degrees of each other run the same way; crossing and branching roads do not. */
const SAME_DIRECTION = Math.cos(Math.PI / 12);
const METERS_PER_DEGREE = 111_195;

type Shape = {
  points: Position[];
  length: number;
  west: number;
  south: number;
  east: number;
  north: number;
};

/** Projects lines to meters. One region is small enough to share a single longitude scale. */
function projector(latitude: number) {
  const scale = METERS_PER_DEGREE * Math.cos((latitude * Math.PI) / 180);
  return ({ coordinates }: LineString): Shape => {
    const points = coordinates.map(([x, y]): Position => [x * scale, y * METERS_PER_DEGREE]);
    let [west, south, east, north] = [Infinity, Infinity, -Infinity, -Infinity];
    let length = 0;
    for (const [index, [x, y]] of points.entries()) {
      west = Math.min(west, x);
      south = Math.min(south, y);
      east = Math.max(east, x);
      north = Math.max(north, y);
      if (index > 0) length += Math.hypot(x - points[index - 1][0], y - points[index - 1][1]);
    }
    return { points, length, west, south, east, north };
  };
}

function boundsTouch(first: Shape, second: Shape, tolerance: number): boolean {
  return (
    first.west <= second.east + tolerance &&
    second.west <= first.east + tolerance &&
    first.south <= second.north + tolerance &&
    second.south <= first.north + tolerance
  );
}

/**
 * The part of edge a-b, as fractions of it, that lies within the tolerance of edge c-d. A parallel
 * stretch must also run the same way and end where c-d ends, so touching roads share nothing.
 */
function sharedStretch(
  [a, b]: [Position, Position],
  [c, d]: [Position, Position],
  tolerance: number,
  parallel: boolean,
): [number, number] | null {
  const length = Math.hypot(d[0] - c[0], d[1] - c[1]);
  if (!length) return null;
  const [ux, uy] = [(d[0] - c[0]) / length, (d[1] - c[1]) / length];
  if (parallel) {
    const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
    if (Math.abs(dx * ux + dy * uy) < SAME_DIRECTION * Math.hypot(dx, dy)) return null;
  }
  const beyond = parallel ? SAME_ROAD : tolerance;
  let [start, end] = [0, 1];
  const clip = (from: number, to: number, low: number, high: number) => {
    if (from === to) {
      if (from < low || from > high) end = -1;
      return;
    }
    const [first, second] = [(low - from) / (to - from), (high - from) / (to - from)];
    start = Math.max(start, Math.min(first, second));
    end = Math.min(end, Math.max(first, second));
  };
  const along = ([x, y]: Position) => (x - c[0]) * ux + (y - c[1]) * uy;
  const across = ([x, y]: Position) => (y - c[1]) * ux - (x - c[0]) * uy;
  clip(across(a), across(b), -tolerance, tolerance);
  if (end > start) clip(along(a), along(b), -beyond, length + beyond);
  return end > start ? [start, end] : null;
}

/** Meters of this line that the other lines together run along. */
function sharedLength(shape: Shape, others: Shape[], tolerance: number, parallel = false): number {
  const near = others.filter((other) => boundsTouch(shape, other, tolerance));
  let total = 0;
  for (let i = 1; near.length > 0 && i < shape.points.length; i++) {
    const edge: [Position, Position] = [shape.points[i - 1], shape.points[i]];
    const stretches: Array<[number, number]> = [];
    for (const { points } of near) {
      for (let j = 1; j < points.length; j++) {
        const stretch = sharedStretch(edge, [points[j - 1], points[j]], tolerance, parallel);
        if (stretch) stretches.push(stretch);
      }
    }
    let [reached, fraction] = [0, 0];
    for (const [start, end] of stretches.sort((x, y) => x[0] - y[0])) {
      fraction += Math.max(0, end - Math.max(start, reached));
      reached = Math.max(reached, end);
    }
    total += fraction * Math.hypot(edge[1][0] - edge[0][0], edge[1][1] - edge[0][1]);
  }
  return total;
}

/** The least a line must share with another one before both count as the same stretch of road. */
function sameRoadRun(first: Shape, second: Shape, tolerance: number): number {
  return Math.min(MINIMUM_RUN + 2 * tolerance, Math.min(first.length, second.length) * 0.6);
}

/** True when both lines run along the same stretch of road; crossing or touching is not enough. */
function overlaps(first: Shape, second: Shape, tolerance = SAME_ROAD): boolean {
  if (!boundsTouch(first, second, tolerance)) return false;
  const [shorter, longer] = first.length <= second.length ? [first, second] : [second, first];
  return sharedLength(shorter, [longer], tolerance) >= sameRoadRun(first, second, tolerance);
}

/**
 * True when a line runs closely beside a stretch of road that no explained line runs beside. Two
 * roads a few meters apart look the same as one shifted road, so this only shows a possible match.
 */
function mayReplace(road: Shape, line: Shape, explained: Shape[]): boolean {
  const run = (lines: Shape[]) => sharedLength(road, lines, REDRAWN_ROAD, true);
  return run([...explained, line]) - run(explained) >= sameRoadRun(road, line, REDRAWN_ROAD);
}

/** True when the other lines together run along every part of this one. */
function fullyCovered(shape: Shape, others: Shape[], tolerance = SAME_ROAD): boolean {
  const gap = shape.length - sharedLength(shape, others, tolerance);
  return gap <= Math.min(NEGLIGIBLE_GAP, shape.length / 2);
}

const GRID_METERS = 200;
const MAXIMUM_CELLS = 400;

/** Finds sections near a line without comparing every pair in the region. */
function nearbyIndex(
  segments: TerritorySegmentVersion[],
  shape: (s: TerritorySegmentVersion) => Shape,
) {
  const cells = new Map<string, TerritorySegmentVersion[]>();
  // Null for abnormally large bounds, which are compared directly instead of filling the grid.
  const cellsOf = ({ west, south, east, north }: Shape): string[] | null => {
    const cell = (value: number) => Math.floor(value / GRID_METERS);
    const [left, right] = [cell(west - REDRAWN_ROAD), cell(east + REDRAWN_ROAD)];
    const [bottom, top] = [cell(south - REDRAWN_ROAD), cell(north + REDRAWN_ROAD)];
    if (!((right - left + 1) * (top - bottom + 1) <= MAXIMUM_CELLS)) return null;
    const keys: string[] = [];
    for (let x = left; x <= right; x++) {
      for (let y = bottom; y <= top; y++) keys.push(`${x}:${y}`);
    }
    return keys;
  };
  const oversized: TerritorySegmentVersion[] = [];
  for (const segment of segments) {
    const keys = cellsOf(shape(segment));
    if (!keys) oversized.push(segment);
    for (const key of keys ?? []) {
      const cell = cells.get(key);
      if (cell) cell.push(segment);
      else cells.set(key, [segment]);
    }
  }
  return (target: Shape) => {
    const keys = cellsOf(target);
    const candidates = keys
      ? [...new Set([...keys.flatMap((key) => cells.get(key) ?? []), ...oversized])]
      : segments;
    return candidates.filter((segment) => boundsTouch(target, shape(segment), REDRAWN_ROAD));
  };
}

function geometryKey(geometry: LineString): string {
  return JSON.stringify(geometry.coordinates);
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group) group.push(item);
    else groups.set(key(item), [item]);
  }
  return groups;
}

/** Pairs known sections with imported sections that have exactly the same geometry. */
function matchExactGeometry(
  known: SegmentIdentity[],
  imported: TerritorySegmentVersion[],
): Map<TerritorySegmentVersion, SegmentIdentity> {
  const byGeometry = groupBy(imported, ({ geometry }) => geometryKey(geometry));
  const matches = new Map<TerritorySegmentVersion, SegmentIdentity>();
  const available = (section: SegmentIdentity) =>
    (byGeometry.get(geometryKey(section.geometry)) ?? []).filter(
      (candidate) => !matches.has(candidate),
    );
  const renumbered = known.filter((section) => {
    const sameId = available(section).find(({ id }) => id === section.id);
    if (sameId) matches.set(sameId, section);
    return !sameId;
  });
  for (const section of renumbered) {
    const candidates = available(section);
    const sameSource = candidates.filter(
      ({ sourceSegmentId }) => sourceSegmentId === section.sourceSegmentId,
    );
    const choices = sameSource.length > 0 ? sameSource : candidates;
    // Several identical candidates cannot be told apart, so the saved section is kept instead.
    if (choices.length === 1) matches.set(choices[0], section);
  }
  return matches;
}

type Address = TerritorySegmentVersion['addresses'][number];

function addressKey({ number, street }: Address): string {
  return JSON.stringify([number?.trim().toLowerCase() ?? null, street.trim().toLowerCase()]);
}

const SAME_NUMBER_AMBIGUITY = 100;

/**
 * Compares two addresses with the same number and street. An equal position or postcode proves one
 * home, as it does in the importer. Without either, a nearby pair cannot be told apart.
 */
function sameHome(first: Address, second: Address): boolean | 'unclear' {
  const [[x, y], [otherX, otherY]] = [first.position, second.position];
  if (x === otherX && y === otherY) return true;
  if (!first.number) return false;
  const normal = (value: string | null) => value?.trim().toLowerCase() || null;
  const postcode = normal(first.postcode);
  if (postcode && postcode === normal(second.postcode)) return true;
  const scale = Math.cos((y * Math.PI) / 180);
  const meters = Math.hypot((x - otherX) * scale, y - otherY) * METERS_PER_DEGREE;
  return meters <= SAME_NUMBER_AMBIGUITY ? 'unclear' : false;
}

/** Finds whether an address is already one of the homes on the given sections. */
function homeLookup(segments: Iterable<TerritorySegmentVersion>) {
  const homes = groupBy(
    [...segments].flatMap(({ addresses }) => addresses),
    addressKey,
  );
  return (address: Address): boolean | 'unclear' => {
    const results = (homes.get(addressKey(address)) ?? []).map((home) => sameHome(home, address));
    return results.includes(true) || (results.includes('unclear') ? 'unclear' : false);
  };
}

/**
 * True when a refreshed section is the saved one with its line redrawn: the same ID on the same
 * source road with exactly the same homes. An ID alone can move to another piece when a road is
 * split differently, and a section without listed homes has nothing to show that it stayed.
 */
function sameStreet(saved: TerritorySegmentVersion, refreshed: TerritorySegmentVersion): boolean {
  if (saved.sourceSegmentId !== refreshed.sourceSegmentId) return false;
  if (saved.estimatedHomes !== refreshed.estimatedHomes) return false;
  const homes = ({ addresses }: TerritorySegmentVersion) =>
    addresses
      .map(({ number, street, postcode, position }) =>
        JSON.stringify([number, street, postcode, position]),
      )
      .sort();
  const [first, second] = [homes(saved), homes(refreshed)];
  return (
    first.length > 0 &&
    first.length === second.length &&
    first.every((address, index) => address === second[index])
  );
}

/** True when two sections with one street name end at the same point. */
function sharesNamedEnd(
  first: TerritorySegmentVersion,
  second: TerritorySegmentVersion,
  shape: (s: TerritorySegmentVersion) => Shape,
): boolean {
  if (first.streetName.toLowerCase() !== second.streetName.toLowerCase()) return false;
  const ends = ({ points }: Shape) => [points[0], points[points.length - 1]];
  return ends(shape(first)).some(([x, y]) =>
    ends(shape(second)).some(([otherX, otherY]) => Math.hypot(x - otherX, y - otherY) <= SAME_ROAD),
  );
}

/** Stops when one saved ID already names different streets in its packets, coverage, or map row. */
function rejectConflictingHistory(
  current: TerritorySegmentVersion[],
  archived: SegmentIdentity[],
  project: (geometry: LineString) => Shape,
): void {
  const named = new Map(current.map(({ id, geometry }) => [id, geometry]));
  for (const { id, geometry } of archived) {
    const other = named.get(id);
    if (!other) named.set(id, geometry);
    else if (geometryKey(other) !== geometryKey(geometry)) {
      const [first, second] = [project(other), project(geometry)];
      if (!fullyCovered(first, [second]) || !fullyCovered(second, [first])) {
        throw new TerritoryIdentityConflictError(
          'Saved outreach under one identity names different streets',
        );
      }
    }
  }
}

export function mergeTerritoryImport(input: TerritoryIdentityMergeInput): {
  segments: TerritorySegmentVersion[];
  excludedIds: Set<string>;
} {
  const { current, imported, protectedIds, excludedIds, archived, generation } = input;
  const project = projector((current[0] ?? imported[0])?.geometry.coordinates[0][1] ?? 0);
  const shapes = new Map(
    [...current, ...imported].map((segment) => [segment, project(segment.geometry)]),
  );
  const shape = (segment: TerritorySegmentVersion) => shapes.get(segment) as Shape;
  rejectConflictingHistory(current, archived, project);
  const currentIds = new Set(current.map(({ id }) => id));
  const orphaned = [
    ...new Map(
      archived.filter(({ id }) => !currentIds.has(id)).map((section) => [section.id, section]),
    ).values(),
  ];
  const nearCurrent = nearbyIndex(current, shape);
  const nearImported = nearbyIndex(imported, shape);
  const currentBySource = groupBy(current, ({ sourceSegmentId }) => sourceSegmentId);
  const importedBySource = groupBy(imported, ({ sourceSegmentId }) => sourceSegmentId);
  const currentGeometries = new Set(current.map(({ geometry }) => geometryKey(geometry)));
  const importedGeometries = new Set(imported.map(({ geometry }) => geometryKey(geometry)));

  const matches = matchExactGeometry(
    [...current.filter(({ id }) => protectedIds.has(id) || excludedIds.has(id)), ...orphaned],
    imported,
  );
  const matchedIds = new Set([...matches.values()].map(({ id }) => id));

  // Keep each protected section whose exact geometry is gone, and replace whole affected pieces
  // on both sides until kept and fresh sections no longer run along the same road.
  const kept = new Set(current.filter(({ id }) => protectedIds.has(id) && !matchedIds.has(id)));
  const dropped = new Set<TerritorySegmentVersion>();
  const replaced = new Set<TerritorySegmentVersion>();
  const redrawnSources = new Set<string>();
  const extendedSources = new Set<string>();
  const queue = [...kept].map((segment) => ({ segment, saved: true }));
  const keep = (segment: TerritorySegmentVersion) => {
    if (kept.has(segment)) return;
    kept.add(segment);
    queue.push({ segment, saved: true });
  };
  const drop = (segment: TerritorySegmentVersion) => {
    if (dropped.has(segment)) return;
    dropped.add(segment);
    queue.push({ segment, saved: false });
  };
  // A redrawn road's changed pieces cannot be compared one by one, so its saved pieces all stay.
  // Pieces that only touch the saved road extend it and are added.
  const keepRedrawnSource = (source: string) => {
    const saved = currentBySource.get(source);
    if (!saved || redrawnSources.has(source)) return;
    redrawnSources.add(source);
    for (const segment of saved) {
      if (!importedGeometries.has(geometryKey(segment.geometry))) keep(segment);
    }
    for (const segment of importedBySource.get(source) ?? []) {
      if (currentGeometries.has(geometryKey(segment.geometry))) continue;
      if (saved.some((other) => overlaps(shape(segment), shape(other), REDRAWN_ROAD))) {
        drop(segment);
      } else {
        extendedSources.add(source);
      }
    }
  };
  for (let next = queue.pop(); next; next = queue.pop()) {
    const { segment, saved } = next;
    const nearby = (saved ? nearImported : nearCurrent)(shape(segment));
    const covered = fullyCovered(shape(segment), nearby.map(shape));
    let affected = nearby.filter((other) => overlaps(shape(segment), shape(other)));
    if (covered && !fullyCovered(shape(segment), affected.map(shape))) {
      // A split point moved a few meters, so a neighbor holds the short remainder of this road.
      affected = nearby.filter(
        (other) =>
          affected.includes(other) ||
          sharedLength(shape(segment), [shape(other)], SAME_ROAD) > NEGLIGIBLE_GAP,
      );
    }
    affected.forEach(saved ? drop : keep);
    if (!covered) {
      if (saved) replaced.add(segment);
      keepRedrawnSource(segment.sourceSegmentId);
    }
  }

  const ambiguous = () =>
    new TerritoryIdentityConflictError(
      'A street tied to saved outreach has an ambiguous replacement',
    );
  // A redrawn road can also return under another source. If its homes, its ends, or a stretch of its
  // line reappear on newly drawn road, keeping both could duplicate the street and choosing one
  // would be a guess. A home moving to a road that was already there is an ordinary reassignment.
  const separate = imported.filter((segment) => !dropped.has(segment));
  const changed =
    replaced.size === 0
      ? []
      : separate.filter(
          (segment) =>
            !currentGeometries.has(geometryKey(segment.geometry)) &&
            !fullyCovered(shape(segment), nearCurrent(shape(segment)).map(shape)),
        );
  for (const segment of replaced) {
    const source = segment.sourceSegmentId;
    // An extension is only certain while the saved road itself is still recognizable.
    if (
      extendedSources.has(source) &&
      !fullyCovered(shape(segment), nearImported(shape(segment)).map(shape), REDRAWN_ROAD)
    ) {
      throw ambiguous();
    }
    const isHome = homeLookup([segment]);
    const beside = nearCurrent(shape(segment));
    const returned = nearImported(shape(segment)).filter(
      (other) => other.sourceSegmentId === source || dropped.has(other),
    );
    for (const other of changed) {
      if (other.sourceSegmentId === source) continue;
      // The saved road's own pieces, and a road that already ran beside it, are accounted for. A
      // hidden section without homes cannot be assigned, so it cannot double saved outreach.
      const explained = () =>
        [
          ...returned,
          ...beside.filter(({ sourceSegmentId }) => sourceSegmentId === other.sourceSegmentId),
        ].map(shape);
      const assignable = other.activationKind !== 'hidden' || other.estimatedHomes > 0;
      if (
        other.addresses.some((address) => address.number && isHome(address)) ||
        (!importedBySource.has(source) && sharesNamedEnd(segment, other, shape)) ||
        (assignable &&
          boundsTouch(shape(segment), shape(other), REDRAWN_ROAD) &&
          mayReplace(shape(segment), shape(other), explained()))
      ) {
        throw ambiguous();
      }
    }
  }

  // Dropping a refreshed section must not lose road the saved sections do not reach. A hidden
  // section without homes cannot be assigned, so it can stay whole; any other one stops the refresh.
  const nearKept = nearbyIndex([...separate, ...kept], shape);
  const replacedSources = new Set([...replaced].map(({ sourceSegmentId }) => sourceSegmentId));
  const keptById = new Map([...kept].map((segment) => [segment.id, segment]));
  for (const segment of dropped) {
    const tolerance = replacedSources.has(segment.sourceSegmentId) ? REDRAWN_ROAD : SAME_ROAD;
    if (fullyCovered(shape(segment), nearKept(shape(segment)).map(shape), tolerance)) continue;
    // A kept section proven to be this same street stands for all of it while the refreshed line
    // stays close. Farther out the source may have added road, which must not be lost.
    const saved = keptById.get(segment.id);
    if (
      saved &&
      sameStreet(saved, segment) &&
      fullyCovered(shape(segment), [shape(saved)], SAME_STREET_REDRAWN)
    ) {
      continue;
    }
    if (segment.activationKind !== 'hidden' || segment.estimatedHomes > 0) {
      throw new TerritoryIdentityConflictError(
        'A refreshed street joins saved outreach to a new stretch of road',
      );
    }
    dropped.delete(segment);
  }
  const fresh = imported.filter((segment) => !dropped.has(segment));

  const keptHome = homeLookup(kept);
  const otherSavedHome = homeLookup(current.filter((segment) => !kept.has(segment)));
  /** Leaves homes that a kept section still holds out of a refreshed section. */
  const withoutKeptHomes = (segment: TerritorySegmentVersion): TerritorySegmentVersion => {
    const addresses = segment.addresses.filter((address) => {
      const held = keptHome(address);
      // The saved region may already show that these are two separate homes.
      if (held === 'unclear' && otherSavedHome(address) !== true) throw ambiguous();
      return held !== true;
    });
    const removed = segment.addresses.length - addresses.length;
    if (removed === 0) return segment;
    const estimatedHomes = Math.max(0, segment.estimatedHomes - removed);
    // The importer hides these larger roads when they have no homes.
    const empty =
      estimatedHomes === 0 && !['residential', 'living_street'].includes(segment.roadClass);
    const activationKind = empty ? 'hidden' : segment.activationKind;
    return { ...segment, addresses, estimatedHomes, activationKind };
  };

  const manualIds = new Set(
    current.filter(({ activationKind }) => activationKind === 'manual').map(({ id }) => id),
  );
  const unchangedIds = new Set([
    ...[...kept].map(({ id }) => id),
    ...fresh.flatMap((segment) => matches.get(segment)?.id ?? []),
  ]);
  const usedIds = new Set([...unchangedIds, ...orphaned.map(({ id }) => id)]);
  const importedIds = new Set(imported.map(({ id }) => id));
  const segments = [
    ...fresh.map((source): TerritorySegmentVersion => {
      const segment = withoutKeptHomes(source);
      const match = matches.get(source);
      if (match) {
        // Refreshed data may reclassify a road but never hides an approved activation or a
        // section tied to saved outreach.
        let { activationKind } = segment;
        if (manualIds.has(match.id)) activationKind = 'manual';
        else if (protectedIds.has(match.id)) activationKind = 'automatic';
        return { ...segment, id: match.id, activationKind };
      }
      if (!usedIds.has(segment.id)) return segment;
      // The ID already names another section, so this one gets an ID tied to this refresh.
      const id = `${segment.id}@${generation}`;
      if (usedIds.has(id) || importedIds.has(id)) {
        throw new TerritoryIdentityConflictError('Two street sections would share one identity');
      }
      return { ...segment, id };
    }),
    // An earlier refresh may have hidden a section tied to saved outreach. Siblings that are only
    // kept to avoid a gap stay as they were.
    ...current
      .filter((segment) => kept.has(segment))
      .map(
        (segment): TerritorySegmentVersion =>
          segment.activationKind === 'hidden' && protectedIds.has(segment.id)
            ? { ...segment, activationKind: 'automatic' }
            : segment,
      ),
  ];

  const nearRemaining = nearbyIndex([...fresh, ...kept], shape);
  for (const { id, geometry } of orphaned) {
    if (unchangedIds.has(id)) continue;
    const saved = project(geometry);
    if (nearRemaining(saved).some((segment) => overlaps(saved, shape(segment)))) {
      throw new TerritoryIdentityConflictError(
        'Saved outreach without a current section overlaps a different street section',
      );
    }
  }
  return {
    segments,
    excludedIds: new Set([...excludedIds].filter((id) => unchangedIds.has(id))),
  };
}
