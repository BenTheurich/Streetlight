import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import path from 'node:path';
import type { LineString, Polygon, Position } from './territory-geometry.ts';
import { isOvertureReleaseSince } from './territory-import.ts';

const IMPORT_REQUEST_TOLERANCE = 1e-9;
const IMPORT_TIMEOUT_MS = 15 * 60_000;
const IMPORT_STAGE_PREFIX = 'STREETLIGHT_STAGE:';
const IMPORT_SOURCE_PREFIX = 'STREETLIGHT_SOURCE:';
const IMPORT_ERROR_PREFIX = 'STREETLIGHT_ERROR:';
const OLDEST_IMPORT_RELEASE_DATE = '2026-10-21';

export type OvertureImportStage =
  | 'downloading_streets'
  | 'downloading_buildings'
  | 'matching'
  | 'preparing';

export type OvertureImportSource = { release: string; schemaVersion: string };

export type OvertureImportErrorCode =
  | 'transient'
  | 'incompatible'
  | 'unavailable'
  | 'timeout'
  | 'start_failed'
  | 'invalid_output'
  | 'unknown';

export class OvertureImportError extends Error {
  readonly code: OvertureImportErrorCode;

  constructor(code: OvertureImportErrorCode, message: string) {
    super(message);
    this.name = 'OvertureImportError';
    this.code = code;
  }
}

export type ImportedSegmentAddress = {
  number: string | null;
  street: string;
  locality: string | null;
  postcode: string | null;
  position: Position;
};

export type ImportedTerritorySegment = {
  id: string;
  sourceSegmentId: string;
  roadGroupId: string;
  roadClass: string;
  streetName: string;
  geometry: LineString;
  estimatedHomes: number;
  activationKind: 'automatic' | 'hidden';
  addresses: ImportedSegmentAddress[];
};

export type ImportedApartmentEvidence = {
  id: string;
  sourceId: string;
  address: string | null;
  position: Position;
  geometry: ImportedMapBuilding['geometry'] | null;
  apartmentBuilding: boolean;
  distinctUnits: number;
};

export type ImportedApartmentSite = {
  id: string;
  sourceId: string;
  name: string | null;
  address: string | null;
  position: Position;
  boundary: ImportedMapBuilding['geometry'] | null;
  groupingKind: 'source_boundary' | 'ungrouped';
  members: ImportedApartmentEvidence[];
};

export type ImportQuality = {
  totalAddresses: number;
  assignedAddresses: number;
  spatiallyAssignedAddresses: number;
  inferredRoads: number;
  unmatchedAddresses: number;
  unresolvedClusters: number;
  totalResidentialBuildings: number;
  fallbackBuildings: number;
  unmatchedResidentialBuildings: number;
  populatedUnnamedRoads: number;
  buildingAddressDisagreements: number;
  warnings: string[];
};

export type ImportedMapBuilding = {
  source: 'overture' | 'fema';
  sourceId: string;
  geometry:
    | Polygon
    | {
        type: 'MultiPolygon';
        coordinates: Position[][][];
      };
  fema: null | {
    addressSourceId: string;
    distanceMeters: number;
    occupancy: 'Single Family Dwelling';
    outbuilding: false;
    source: string | null;
    productDate: string | null;
    imageDate: string | null;
  };
};

export type ImportedTerritoryInput = {
  release: string;
  center: Position;
  radiusMiles: number;
  completedAt: string;
  normalizerVersion: 12;
  buildingMode: 'overture_fema' | 'overture_only';
  mapBuildings: ImportedMapBuilding[];
  quality: ImportQuality;
  apartmentSites: ImportedApartmentSite[];
  segments: ImportedTerritorySegment[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
}

function isPosition(value: unknown): value is Position {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((coordinate) => typeof coordinate === 'number' && Number.isFinite(coordinate))
  );
}

function isGeographicPosition(value: unknown): value is Position {
  return (
    isPosition(value) && value[0] >= -180 && value[0] <= 180 && value[1] >= -90 && value[1] <= 90
  );
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isImportedAddress(value: unknown): value is ImportedSegmentAddress {
  return (
    isRecord(value) &&
    hasKeys(value, ['locality', 'number', 'position', 'postcode', 'street']) &&
    isNullableString(value.number) &&
    typeof value.street === 'string' &&
    value.street.trim() !== '' &&
    isNullableString(value.locality) &&
    isNullableString(value.postcode) &&
    isGeographicPosition(value.position)
  );
}

function isIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function isPolygonCoordinates(value: unknown): value is Position[][] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (ring) =>
        Array.isArray(ring) &&
        ring.length >= 4 &&
        ring.every(isGeographicPosition) &&
        ring[0][0] === ring.at(-1)?.[0] &&
        ring[0][1] === ring.at(-1)?.[1],
    )
  );
}

function isAreaGeometry(value: unknown): value is ImportedMapBuilding['geometry'] {
  return (
    isRecord(value) &&
    hasKeys(value, ['coordinates', 'type']) &&
    ((value.type === 'Polygon' && isPolygonCoordinates(value.coordinates)) ||
      (value.type === 'MultiPolygon' &&
        Array.isArray(value.coordinates) &&
        value.coordinates.length > 0 &&
        value.coordinates.every(isPolygonCoordinates)))
  );
}

function parseMapBuildings(value: unknown, mode: unknown): ImportedMapBuilding[] {
  if ((mode !== 'overture_fema' && mode !== 'overture_only') || !Array.isArray(value)) {
    failImportOutput();
  }
  const ids = new Set<string>();
  return value.map((building): ImportedMapBuilding => {
    if (
      !isRecord(building) ||
      !hasKeys(building, ['fema', 'geometry', 'source', 'sourceId']) ||
      (building.source !== 'overture' && building.source !== 'fema') ||
      typeof building.sourceId !== 'string' ||
      building.sourceId.trim() === '' ||
      ids.has(`${building.source}:${building.sourceId}`) ||
      !isRecord(building.geometry) ||
      !hasKeys(building.geometry, ['coordinates', 'type']) ||
      !isAreaGeometry(building.geometry)
    ) {
      failImportOutput();
    }
    const geometry = building.geometry as ImportedMapBuilding['geometry'];
    if (building.source === 'overture') {
      if (building.fema !== null) failImportOutput();
      ids.add(`overture:${building.sourceId}`);
      return { source: 'overture', sourceId: building.sourceId, geometry, fema: null };
    }
    if (
      mode !== 'overture_fema' ||
      !isRecord(building.fema) ||
      !hasKeys(building.fema, [
        'addressSourceId',
        'distanceMeters',
        'imageDate',
        'occupancy',
        'outbuilding',
        'productDate',
        'source',
      ]) ||
      typeof building.fema.addressSourceId !== 'string' ||
      building.fema.addressSourceId.trim() === '' ||
      typeof building.fema.distanceMeters !== 'number' ||
      !Number.isFinite(building.fema.distanceMeters) ||
      building.fema.distanceMeters < 0 ||
      building.fema.distanceMeters > 10 ||
      building.fema.occupancy !== 'Single Family Dwelling' ||
      building.fema.outbuilding !== false ||
      !isNullableString(building.fema.source) ||
      !isNullableString(building.fema.productDate) ||
      !isNullableString(building.fema.imageDate) ||
      (building.fema.productDate !== null && !isIsoTimestamp(building.fema.productDate)) ||
      (building.fema.imageDate !== null && !isIsoTimestamp(building.fema.imageDate))
    ) {
      failImportOutput();
    }
    ids.add(`fema:${building.sourceId}`);
    return {
      source: 'fema',
      sourceId: building.sourceId,
      geometry,
      fema: {
        addressSourceId: building.fema.addressSourceId,
        distanceMeters: building.fema.distanceMeters,
        occupancy: 'Single Family Dwelling',
        outbuilding: false,
        source: building.fema.source,
        productDate: building.fema.productDate,
        imageDate: building.fema.imageDate,
      },
    };
  });
}

function isSuccessfulImportQuality(value: unknown): value is ImportQuality {
  const countKeys = [
    'assignedAddresses',
    'buildingAddressDisagreements',
    'fallbackBuildings',
    'inferredRoads',
    'populatedUnnamedRoads',
    'spatiallyAssignedAddresses',
    'totalAddresses',
    'totalResidentialBuildings',
    'unmatchedAddresses',
    'unmatchedResidentialBuildings',
    'unresolvedClusters',
  ];
  return (
    isRecord(value) &&
    hasKeys(value, [
      'assignedAddresses',
      'buildingAddressDisagreements',
      'fallbackBuildings',
      'inferredRoads',
      'populatedUnnamedRoads',
      'spatiallyAssignedAddresses',
      'totalAddresses',
      'totalResidentialBuildings',
      'unmatchedAddresses',
      'unmatchedResidentialBuildings',
      'unresolvedClusters',
      'warnings',
    ]) &&
    countKeys.every((key) => Number.isInteger(value[key]) && (value[key] as number) >= 0) &&
    Array.isArray(value.warnings) &&
    value.warnings.every((warning) => typeof warning === 'string' && warning.trim() !== '') &&
    (value.assignedAddresses as number) + (value.unmatchedAddresses as number) ===
      value.totalAddresses &&
    (value.spatiallyAssignedAddresses as number) <= (value.assignedAddresses as number) &&
    (value.fallbackBuildings as number) + (value.unmatchedResidentialBuildings as number) <=
      (value.totalResidentialBuildings as number)
  );
}

function isSupportedSource(release: unknown, schemaVersion: unknown): boolean {
  return (
    isOvertureReleaseSince(release, OLDEST_IMPORT_RELEASE_DATE) &&
    typeof schemaVersion === 'string' &&
    /^2\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(schemaVersion)
  );
}

function failImportOutput(): never {
  throw new OvertureImportError('invalid_output', 'Invalid Overture import output');
}

export function buildImporterArguments(center: Position, radiusMiles: number): string[] {
  if (!isGeographicPosition(center)) {
    throw new Error('Invalid import center');
  }
  if (!Number.isFinite(radiusMiles) || radiusMiles <= 0) {
    throw new Error('Invalid import radius');
  }
  return [
    '--longitude',
    String(center[0]),
    '--latitude',
    String(center[1]),
    '--radius-miles',
    String(radiusMiles),
  ];
}

export function parseOvertureImportOutput(stdout: string): ImportedTerritoryInput {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    failImportOutput();
  }
  if (
    !isRecord(value) ||
    !hasKeys(value, [
      'apartmentSites',
      'buildingMode',
      'center',
      'completedAt',
      'mapBuildings',
      'normalizerVersion',
      'quality',
      'radiusMiles',
      'release',
      'schemaVersion',
      'segments',
    ]) ||
    !isSupportedSource(value.release, value.schemaVersion) ||
    !isGeographicPosition(value.center) ||
    !Number.isFinite(value.radiusMiles) ||
    (value.radiusMiles as number) <= 0 ||
    !isIsoTimestamp(value.completedAt) ||
    value.normalizerVersion !== 12 ||
    !isSuccessfulImportQuality(value.quality) ||
    !Array.isArray(value.apartmentSites) ||
    !Array.isArray(value.segments) ||
    value.segments.length === 0
  ) {
    failImportOutput();
  }
  const mapBuildings = parseMapBuildings(value.mapBuildings, value.buildingMode);

  const apartmentIds = new Set<string>();
  const evidenceIds = new Set<string>();
  const apartmentSites = value.apartmentSites.map((site): ImportedApartmentSite => {
    if (
      !isRecord(site) ||
      !hasKeys(site, [
        'address',
        'boundary',
        'groupingKind',
        'id',
        'members',
        'name',
        'position',
        'sourceId',
      ]) ||
      typeof site.id !== 'string' ||
      site.id.trim() === '' ||
      apartmentIds.has(site.id) ||
      typeof site.sourceId !== 'string' ||
      site.sourceId.trim() === '' ||
      !isNullableString(site.name) ||
      !isNullableString(site.address) ||
      !isGeographicPosition(site.position) ||
      (site.groupingKind !== 'source_boundary' && site.groupingKind !== 'ungrouped') ||
      !Array.isArray(site.members) ||
      site.members.length === 0 ||
      (site.groupingKind === 'source_boundary'
        ? !isAreaGeometry(site.boundary)
        : site.boundary !== null)
    ) {
      failImportOutput();
    }
    const members = site.members.map((member): ImportedApartmentEvidence => {
      if (
        !isRecord(member) ||
        !hasKeys(member, [
          'address',
          'apartmentBuilding',
          'distinctUnits',
          'geometry',
          'id',
          'position',
          'sourceId',
        ]) ||
        typeof member.id !== 'string' ||
        member.id.trim() === '' ||
        evidenceIds.has(member.id) ||
        typeof member.sourceId !== 'string' ||
        member.sourceId.trim() === '' ||
        !isNullableString(member.address) ||
        !isGeographicPosition(member.position) ||
        !(member.geometry === null || isAreaGeometry(member.geometry)) ||
        typeof member.apartmentBuilding !== 'boolean' ||
        !Number.isInteger(member.distinctUnits) ||
        (member.distinctUnits as number) < 0
      ) {
        failImportOutput();
      }
      evidenceIds.add(member.id);
      return {
        id: member.id,
        sourceId: member.sourceId,
        address: member.address,
        position: member.position,
        geometry: member.geometry,
        apartmentBuilding: member.apartmentBuilding,
        distinctUnits: member.distinctUnits as number,
      };
    });
    apartmentIds.add(site.id);
    return {
      id: site.id,
      sourceId: site.sourceId,
      name: site.name,
      address: site.address,
      position: site.position,
      boundary: site.boundary as ImportedApartmentSite['boundary'],
      groupingKind: site.groupingKind,
      members,
    };
  });

  const ids = new Set<string>();
  const segments = value.segments.map((segment): ImportedTerritorySegment => {
    if (
      !isRecord(segment) ||
      !hasKeys(segment, [
        'activationKind',
        'addresses',
        'estimatedHomes',
        'geometry',
        'id',
        'roadClass',
        'roadGroupId',
        'sourceSegmentId',
        'streetName',
      ]) ||
      typeof segment.id !== 'string' ||
      segment.id.trim() === '' ||
      ids.has(segment.id) ||
      typeof segment.sourceSegmentId !== 'string' ||
      segment.sourceSegmentId.trim() === '' ||
      typeof segment.roadGroupId !== 'string' ||
      segment.roadGroupId.trim() === '' ||
      typeof segment.roadClass !== 'string' ||
      segment.roadClass.trim() === '' ||
      typeof segment.streetName !== 'string' ||
      segment.streetName.trim() === '' ||
      !Number.isInteger(segment.estimatedHomes) ||
      (segment.estimatedHomes as number) < 0 ||
      (segment.estimatedHomes as number) > 100 ||
      (segment.activationKind !== 'automatic' && segment.activationKind !== 'hidden') ||
      !Array.isArray(segment.addresses) ||
      !segment.addresses.every(isImportedAddress) ||
      !isRecord(segment.geometry) ||
      !hasKeys(segment.geometry, ['coordinates', 'type']) ||
      segment.geometry.type !== 'LineString' ||
      !Array.isArray(segment.geometry.coordinates) ||
      segment.geometry.coordinates.length < 2 ||
      !segment.geometry.coordinates.every(isGeographicPosition)
    ) {
      failImportOutput();
    }
    ids.add(segment.id);
    return {
      id: segment.id,
      sourceSegmentId: segment.sourceSegmentId,
      roadGroupId: segment.roadGroupId,
      roadClass: segment.roadClass,
      streetName: segment.streetName,
      geometry: {
        type: 'LineString',
        coordinates: segment.geometry.coordinates,
      },
      estimatedHomes: segment.estimatedHomes as number,
      activationKind: segment.activationKind,
      addresses: segment.addresses.map((address) => ({
        number: address.number,
        street: address.street,
        locality: address.locality,
        postcode: address.postcode,
        position: address.position,
      })),
    };
  });

  return {
    release: value.release as string,
    center: value.center,
    radiusMiles: value.radiusMiles as number,
    completedAt: value.completedAt,
    normalizerVersion: 12,
    buildingMode: value.buildingMode as ImportedTerritoryInput['buildingMode'],
    mapBuildings,
    quality: {
      totalAddresses: value.quality.totalAddresses as number,
      assignedAddresses: value.quality.assignedAddresses as number,
      spatiallyAssignedAddresses: value.quality.spatiallyAssignedAddresses as number,
      inferredRoads: value.quality.inferredRoads as number,
      unmatchedAddresses: value.quality.unmatchedAddresses as number,
      unresolvedClusters: value.quality.unresolvedClusters as number,
      totalResidentialBuildings: value.quality.totalResidentialBuildings as number,
      fallbackBuildings: value.quality.fallbackBuildings as number,
      unmatchedResidentialBuildings: value.quality.unmatchedResidentialBuildings as number,
      populatedUnnamedRoads: value.quality.populatedUnnamedRoads as number,
      buildingAddressDisagreements: value.quality.buildingAddressDisagreements as number,
      warnings: value.quality.warnings as string[],
    },
    apartmentSites,
    segments,
  };
}

function readProcess(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
  onStage?: (stage: OvertureImportStage) => void,
  onSource?: (source: OvertureImportSource) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderrLines = '';
    let errorCode: OvertureImportErrorCode = 'unknown';
    let settled = false;
    const finish = (action: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      action();
    };
    const timeout = setTimeout(() => {
      finish(() => {
        child.kill();
        reject(new OvertureImportError('timeout', 'Overture import timed out'));
      });
    }, timeoutMs);
    // Only recognized markers are used; other stderr may contain provider text or coordinates.
    const readMarker = (line: string) => {
      if (line.startsWith(IMPORT_STAGE_PREFIX)) {
        const stage = line.slice(IMPORT_STAGE_PREFIX.length);
        if (
          stage === 'downloading_streets' ||
          stage === 'downloading_buildings' ||
          stage === 'matching' ||
          stage === 'preparing'
        ) {
          onStage?.(stage);
        }
      } else if (line.startsWith(IMPORT_SOURCE_PREFIX)) {
        const [release, schemaVersion, ...rest] = line
          .slice(IMPORT_SOURCE_PREFIX.length)
          .split(':');
        if (rest.length === 0 && isSupportedSource(release, schemaVersion)) {
          onSource?.({ release, schemaVersion });
        }
      } else if (line.startsWith(IMPORT_ERROR_PREFIX)) {
        const code = line.slice(IMPORT_ERROR_PREFIX.length);
        if (code === 'transient' || code === 'incompatible' || code === 'unavailable') {
          errorCode = code;
        }
      }
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderrLines += chunk;
      const lines = stderrLines.split(/\r?\n/);
      stderrLines = lines.pop() ?? '';
      for (const line of lines) {
        readMarker(line);
      }
    });
    child.on('error', () => {
      finish(() =>
        reject(new OvertureImportError('start_failed', 'Overture importer could not start')),
      );
    });
    child.on('close', (code) => {
      finish(() => {
        readMarker(stderrLines);
        if (code === 0) {
          resolve(stdout);
        } else {
          reject(new OvertureImportError(errorCode, `Overture importer exited with code ${code}`));
        }
      });
    });
  });
}

export async function readImporterProcess(
  child: ChildProcessWithoutNullStreams,
  center: Position,
  radiusMiles: number,
  timeoutMs = IMPORT_TIMEOUT_MS,
  onStage?: (stage: OvertureImportStage) => void,
  onSource?: (source: OvertureImportSource) => void,
): Promise<ImportedTerritoryInput> {
  const imported = parseOvertureImportOutput(
    await readProcess(child, timeoutMs, onStage, onSource),
  );
  if (
    Math.abs(imported.center[0] - center[0]) > IMPORT_REQUEST_TOLERANCE ||
    Math.abs(imported.center[1] - center[1]) > IMPORT_REQUEST_TOLERANCE ||
    Math.abs(imported.radiusMiles - radiusMiles) > IMPORT_REQUEST_TOLERANCE
  ) {
    throw new OvertureImportError('invalid_output', 'Overture import request mismatch');
  }
  return imported;
}

export function runOvertureImport(
  center: Position,
  radiusMiles: number,
  onStage?: (stage: OvertureImportStage) => void,
  onSource?: (source: OvertureImportSource) => void,
): Promise<ImportedTerritoryInput> {
  const executable = process.env.STREETLIGHT_PYTHON ?? 'python';
  const script = path.join(process.cwd(), 'importer', 'overture_import.py');
  // The importer entry point is explicitly included in next.config.mjs.
  const child = spawn(/*turbopackIgnore: true*/ executable, [
    script,
    ...buildImporterArguments(center, radiusMiles),
  ]);
  return readImporterProcess(child, center, radiusMiles, IMPORT_TIMEOUT_MS, onStage, onSource);
}
