/** Pass a null count when the saved totals may not describe the batch the server will send. */
export function packetDownloadProgress(
  scope: 'newest' | 'active' | 'batch' | null,
  packetCount: number | null,
  newestName: 'newest' | 'previous' = 'newest',
): { busy: boolean; headline?: string; message: string | null } {
  if (!scope) return { busy: false, message: null };
  return {
    busy: true,
    headline:
      scope === 'active'
        ? 'Preparing active packet PDF'
        : `Preparing ${scope === 'batch' ? 'finalized' : newestName} batch PDF`,
    message:
      packetCount === null
        ? 'Preparing packet maps and PDF…'
        : `Preparing ${packetCount} packet maps and PDF…`,
  };
}
