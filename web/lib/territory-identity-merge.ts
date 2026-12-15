import type { ImportedTerritorySegment } from './overture-import.ts';
import type { LineString, Position } from './territory-geometry.ts';

// Overture segment IDs end in a position that shifts when a road is split differently, while
// reservations and coverage follow the ID. Here an ID may only ever stay on the exact geometry it
// already names. See "Street changes during a refresh" in PRODUCT.md.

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
  /** Protected IDs that have no current row, with the last geometry each one named. */
  archived: SegmentIdentity[];
  generation: number;
};

export class TerritoryIdentityConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TerritoryIdentityConflictError';
  }
}

// Degrees. These only absorb floating-point error from points interpolated along one edge:
// 1e-9 is about 0.1 mm, far below the distance between any two real streets.
const COLLINEAR_TOLERANCE = 1e-9;
const MINIMUM_OVERLAP = 1e-8;

type Shape = {
  coordinates: Position[];
  west: number;
  south: number;
  east: number;
  north: number;
};

function shapeOf({ coordinates }: LineString): Shape {
  let [west, south, east, north] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of coordinates) {
    west = Math.min(west, x);
    south = Math.min(south, y);
    east = Math.max(east, x);
    north = Math.max(north, y);
  }
  return { coordinates, west, south, east, north };
}

function distanceToLine(point: Position, start: Position, end: Position, length: number): number {
  return (
    Math.abs(
      (end[0] - start[0]) * (point[1] - start[1]) - (end[1] - start[1]) * (point[0] - start[0]),
    ) / length
  );
}

/** The stretch of edge a-b that edge c-d also runs along, as distances from a. */
function sharedStretch(
  a: Position,
  b: Position,
  c: Position,
  d: Position,
): [number, number] | null {
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const otherLength = Math.hypot(d[0] - c[0], d[1] - c[1]);
  if (!length || !otherLength) return null;
  // Measure against the longer edge so a short edge's rounding error is not extrapolated.
  const collinear =
    length >= otherLength
      ? [c, d].every((point) => distanceToLine(point, a, b, length) <= COLLINEAR_TOLERANCE)
      : [a, b].every((point) => distanceToLine(point, c, d, otherLength) <= COLLINEAR_TOLERANCE);
  if (!collinear) return null;
  const along = (point: Position) =>
    ((point[0] - a[0]) * (b[0] - a[0]) + (point[1] - a[1]) * (b[1] - a[1])) / length;
  const [first, second] = [along(c), along(d)];
  const start = Math.max(0, Math.min(first, second));
  const end = Math.min(length, Math.max(first, second));
  return end - start > MINIMUM_OVERLAP ? [start, end] : null;
}

function boundsTouch(first: Shape, second: Shape): boolean {
  return (
    first.west <= second.east + COLLINEAR_TOLERANCE &&
    second.west <= first.east + COLLINEAR_TOLERANCE &&
    first.south <= second.north + COLLINEAR_TOLERANCE &&
    second.south <= first.north + COLLINEAR_TOLERANCE
  );
}

/** True when both lines run along the same stretch of road; crossing or touching is not enough. */
function overlaps(first: Shape, second: Shape): boolean {
  if (!boundsTouch(first, second)) return false;
  for (let i = 1; i < first.coordinates.length; i++) {
    for (let j = 1; j < second.coordinates.length; j++) {
      if (
        sharedStretch(
          first.coordinates[i - 1],
          first.coordinates[i],
          second.coordinates[j - 1],
          second.coordinates[j],
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

/** True when the other lines together run along every part of this one. */
function fullyCovered(shape: Shape, others: Shape[]): boolean {
  for (let i = 1; i < shape.coordinates.length; i++) {
    const [a, b] = [shape.coordinates[i - 1], shape.coordinates[i]];
    const stretches: Array<[number, number]> = [];
    for (const other of others) {
      for (let j = 1; j < other.coordinates.length; j++) {
        const stretch = sharedStretch(a, b, other.coordinates[j - 1], other.coordinates[j]);
        if (stretch) stretches.push(stretch);
      }
    }
    let reached = 0;
    for (const [start, end] of stretches.sort((x, y) => x[0] - y[0])) {
      if (start - reached > MINIMUM_OVERLAP) return false;
      reached = Math.max(reached, end);
    }
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) - reached > MINIMUM_OVERLAP) return false;
  }
  return true;
}

const GRID_DEGREES = 0.002;

/** Finds lines running along the same road without comparing every pair in the region. */
function overlapIndex(
  segments: TerritorySegmentVersion[],
  shape: (s: TerritorySegmentVersion) => Shape,
) {
  const cells = new Map<string, TerritorySegmentVersion[]>();
  const cellsOf = ({ west, south, east, north }: Shape) => {
    const keys: string[] = [];
    const column = (value: number) => Math.floor(value / GRID_DEGREES);
    for (let x = column(west - COLLINEAR_TOLERANCE); x <= column(east + COLLINEAR_TOLERANCE); x++) {
      for (
        let y = column(south - COLLINEAR_TOLERANCE);
        y <= column(north + COLLINEAR_TOLERANCE);
        y++
      ) {
        keys.push(`${x}:${y}`);
      }
    }
    return keys;
  };
  for (const segment of segments) {
    for (const key of cellsOf(shape(segment))) {
      const cell = cells.get(key);
      if (cell) cell.push(segment);
      else cells.set(key, [segment]);
    }
  }
  return (target: Shape) =>
    [...new Set(cellsOf(target).flatMap((key) => cells.get(key) ?? []))].filter((segment) =>
      overlaps(target, shape(segment)),
    );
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

/** Exact numbered homes assigned to a section. */
function homeKeys({ addresses }: TerritorySegmentVersion): string[] {
  return addresses
    .filter(({ number }) => number)
    .map(({ number, street, position }) =>
      JSON.stringify([number, street.toLowerCase(), position]),
    );
}

/** Both ends of a section, qualified by its street name. */
function endKeys({ streetName, geometry: { coordinates } }: TerritorySegmentVersion): string[] {
  return [coordinates[0], coordinates[coordinates.length - 1]].map((end) =>
    JSON.stringify([streetName.toLowerCase(), end]),
  );
}

export function mergeTerritoryImport(input: TerritoryIdentityMergeInput): {
  segments: TerritorySegmentVersion[];
  excludedIds: Set<string>;
} {
  const { current, imported, protectedIds, excludedIds, archived, generation } = input;
  const shapes = new Map(
    [...current, ...imported].map((segment) => [segment, shapeOf(segment.geometry)]),
  );
  const shape = (segment: TerritorySegmentVersion) => shapes.get(segment) as Shape;
  const overlappingCurrent = overlapIndex(current, shape);
  const overlappingImported = overlapIndex(imported, shape);
  const currentBySource = groupBy(current, ({ sourceSegmentId }) => sourceSegmentId);
  const importedBySource = groupBy(imported, ({ sourceSegmentId }) => sourceSegmentId);

  const matches = matchExactGeometry(
    [...current.filter(({ id }) => protectedIds.has(id) || excludedIds.has(id)), ...archived],
    imported,
  );
  const matchedIds = new Set([...matches.values()].map(({ id }) => id));

  // Keep each protected section whose exact geometry is gone, and replace whole affected pieces
  // on both sides until kept and fresh sections no longer run along the same road.
  const kept = new Set(current.filter(({ id }) => protectedIds.has(id) && !matchedIds.has(id)));
  const dropped = new Set<TerritorySegmentVersion>();
  const replaced = new Set<TerritorySegmentVersion>();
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
  for (let next = queue.pop(); next; next = queue.pop()) {
    const { segment, saved } = next;
    const overlapping = (saved ? overlappingImported : overlappingCurrent)(shape(segment));
    const covered = fullyCovered(shape(segment), overlapping.map(shape));
    if (saved) {
      overlapping.forEach(drop);
      if (!covered) {
        // The road itself was redrawn, so its new pieces cannot be compared one by one.
        replaced.add(segment);
        importedBySource.get(segment.sourceSegmentId)?.forEach(drop);
      }
    } else {
      overlapping.forEach(keep);
      if (!covered) currentBySource.get(segment.sourceSegmentId)?.forEach(keep);
    }
  }

  // A redrawn road can also return under another source. If its homes or ends reappear on a changed
  // section, keeping both would duplicate the street and choosing one would be a guess. While its
  // own source remains, a home moving to a known neighboring road is an ordinary reassignment.
  const currentGeometries = new Set(current.map(({ geometry }) => geometryKey(geometry)));
  const changed = imported.filter(
    (segment) => !dropped.has(segment) && !currentGeometries.has(geometryKey(segment.geometry)),
  );
  const changedHomes = new Set(changed.flatMap(homeKeys));
  const changedEnds = new Set(changed.flatMap(endKeys));
  const newSourceHomes = new Set(
    changed
      .filter(({ sourceSegmentId }) => !currentBySource.has(sourceSegmentId))
      .flatMap(homeKeys),
  );
  for (const segment of replaced) {
    const ambiguous = importedBySource.has(segment.sourceSegmentId)
      ? homeKeys(segment).some((home) => newSourceHomes.has(home))
      : homeKeys(segment).some((home) => changedHomes.has(home)) ||
        endKeys(segment).some((end) => changedEnds.has(end));
    if (ambiguous) {
      throw new TerritoryIdentityConflictError(
        'A street tied to saved outreach has an ambiguous replacement',
      );
    }
  }

  const manualIds = new Set(
    current.filter(({ activationKind }) => activationKind === 'manual').map(({ id }) => id),
  );
  const fresh = imported.filter((segment) => !dropped.has(segment));
  const unchangedIds = new Set([
    ...[...kept].map(({ id }) => id),
    ...fresh.flatMap((segment) => matches.get(segment)?.id ?? []),
  ]);
  const usedIds = new Set([...unchangedIds, ...archived.map(({ id }) => id)]);
  const importedIds = new Set(imported.map(({ id }) => id));
  const segments = [
    ...fresh.map((segment): TerritorySegmentVersion => {
      const match = matches.get(segment);
      if (match) {
        // Refreshed data may reclassify a road but never hides an approved activation.
        const activationKind = manualIds.has(match.id) ? 'manual' : segment.activationKind;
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
    ...current.filter((segment) => kept.has(segment)),
  ];
  return {
    segments,
    excludedIds: new Set([...excludedIds].filter((id) => unchangedIds.has(id))),
  };
}
