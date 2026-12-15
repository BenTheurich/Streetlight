export type RouteOperation =
  | 'batch_finalization'
  | 'coverage_correction'
  | 'coverage_read'
  | 'coverage_settings'
  | 'packet_correction'
  | 'packet_proposals'
  | 'pdf_preparation'
  | 'reconciliation'
  | 'reconciliation_read';

type FailureCategory = 'database' | 'filesystem' | 'map_rendering' | 'unexpected';

const FILESYSTEM_CODES = new Set(['EACCES', 'EIO', 'EMFILE', 'ENOENT', 'ENOSPC', 'EPERM', 'EROFS']);

function failureCategory(error: unknown): FailureCategory {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (code === 'ERR_SQLITE_ERROR') return 'database';
  if (typeof code === 'string' && FILESYSTEM_CODES.has(code)) return 'filesystem';
  return 'unexpected';
}

// Errors can contain church data. Log only these fixed values, never the error or request.
export function logRouteFailure(
  operation: RouteOperation,
  error: unknown,
  category: FailureCategory = failureCategory(error),
): void {
  console.error(JSON.stringify({ event: 'route_failure', operation, category }));
}
