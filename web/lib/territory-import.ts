import type { ImportQuality } from './overture-import.ts';
import type { TerritoryDraftInput } from './territory-draft.ts';
import { type Position, territoryBoundary } from './territory-geometry.ts';

// Display fallback for legacy rows saved without a release. Imports do not select this release.
export const OVERTURE_RELEASE = '2026-10-21.0';
const OLDEST_REUSABLE_RELEASE_DATE = '2026-08-19';
const FOOTPRINT_EPSILON = 1e-9;

export type TerritoryImportMetadata = {
  kind: 'proof' | 'overture';
  release: string | null;
  center: Position | null;
  radiusMiles: number | null;
  completedAt: string | null;
  normalizerVersion: number | null;
  quality: ImportQuality | null;
};

export function isOvertureReleaseSince(value: unknown, oldestDate: string): value is string {
  const date =
    typeof value === 'string'
      ? /^(\d{4}-\d{2}-\d{2})\.(?:0|[1-9]\d*)$/.exec(value)?.[1]
      : undefined;
  if (!date || date < oldestDate) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  // Comparing the round trip rejects impossible dates that Date would roll forward.
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date);
}

export function needsTerritoryImport(
  imported: TerritoryImportMetadata,
  draft: TerritoryDraftInput,
): boolean {
  if (
    imported.kind === 'proof' ||
    !isOvertureReleaseSince(imported.release, OLDEST_REUSABLE_RELEASE_DATE) ||
    imported.normalizerVersion !== 12 ||
    imported.quality == null ||
    imported.center === null ||
    imported.radiusMiles === null
  ) {
    return true;
  }
  const [importWestSouth, importEastSouth, importEastNorth] = territoryBoundary(
    imported.center,
    imported.radiusMiles,
    'square',
  ).coordinates[0];
  const [draftWestSouth, draftEastSouth, draftEastNorth] = territoryBoundary(
    draft.center,
    draft.radiusMiles,
    'square',
  ).coordinates[0];
  return (
    draftWestSouth[0] < importWestSouth[0] - FOOTPRINT_EPSILON ||
    draftWestSouth[1] < importWestSouth[1] - FOOTPRINT_EPSILON ||
    draftEastSouth[0] > importEastSouth[0] + FOOTPRINT_EPSILON ||
    draftEastNorth[1] > importEastNorth[1] + FOOTPRINT_EPSILON
  );
}
