import {
  isFinalizedBatchPayload,
  isPacketProposalPayload,
  readMutationResult,
} from './operation-state.ts';
import type {
  FinalizedBatch,
  PacketDownloadTarget,
  ReviewedPacketGenerationResult,
} from './packet-finalization.ts';

type RequestRow = { id: number; quantity: string; targetHomes: string };
type PacketFeedback = {
  detail: string;
  headline: string;
  operation: 'generation' | 'finalization' | 'download';
  recovery?: 'retry' | 'reload';
  requiresRegeneration?: boolean;
  retryTarget?: PacketDownloadTarget;
  tone: 'error' | 'success';
};
type PacketOperation =
  | { kind: 'generating' | 'finalizing' | 'refreshing' | 'uncertain' }
  | { kind: 'downloading'; target: PacketDownloadTarget };
export type PacketPreparationSnapshot = {
  rows: RequestRow[];
  customName: string;
  result: ReviewedPacketGenerationResult | null;
  confirming: boolean;
  finalized: FinalizedBatch | null;
  operation: PacketOperation | null;
  feedback: PacketFeedback | null;
};
type PacketPreparationOptions = {
  initialResult: ReviewedPacketGenerationResult | null;
  onResult: (result: ReviewedPacketGenerationResult | null) => void;
  clearSelection: () => void;
  refresh: (batch: FinalizedBatch) => Promise<void>;
  request?: typeof fetch;
  savePdf?: (blob: Blob, filename: string) => void;
};

function isProposals(value: unknown): value is ReviewedPacketGenerationResult {
  if (!value || typeof value !== 'object') return false;
  const result = value as Record<string, unknown>;
  return (
    typeof result.proposalFingerprint === 'string' &&
    /^[a-f0-9]{64}$/.test(result.proposalFingerprint) &&
    Array.isArray(result.proposals) &&
    result.proposals.every(isPacketProposalPayload) &&
    Array.isArray(result.proposalIndexes) &&
    result.proposalIndexes.length === result.proposals.length &&
    result.proposalIndexes.every((index, position) => index === position) &&
    Array.isArray(result.warnings) &&
    result.warnings.every((warning) => typeof warning === 'string')
  );
}

/** Short forms of the importer's saved warnings, with how each one affects tract estimates. */
const importWarnings: {
  pattern: RegExp;
  short: string;
  estimates?: 'unreliable' | 'low' | 'off';
}[] = [
  {
    pattern: /^No usable address points were available for this territory\.$/,
    short: 'No usable address points',
    estimates: 'unreliable',
  },
  {
    pattern: /^Address matching is below the (\d+)% reliability target \(([\d.]+)% matched\)\.$/,
    short: '$2% of addresses matched (target $1%)',
    estimates: 'low',
  },
  {
    pattern: /^(\d+) residential building footprint(s?) could not be matched to a road\.$/,
    short: '$1 building$2 unmatched',
    estimates: 'low',
  },
  {
    pattern: /^(\d+) populated road group(s?) still ha(?:s|ve) no supported street name\.$/,
    short: '$1 unnamed road group$2',
  },
  {
    pattern:
      /^(\d+) road group(s?) ha(?:s|ve) materially different address and residential-building counts\.$/,
    short: '$1 road group$2 with differing home counts',
    estimates: 'off',
  },
];

/** Summarizes import warnings for packet work. An unrecognized warning stays as written. */
export function importWarningGuidance(warnings: string[]): {
  action: string;
  headline: string;
  reasons: string;
} {
  const effects = new Set<'unreliable' | 'low' | 'off' | undefined>();
  const reasons = warnings
    .map((warning) => {
      const known = importWarnings.find(({ pattern }) => pattern.test(warning));
      effects.add(known?.estimates);
      return known ? warning.replace(known.pattern, known.short) : warning;
    })
    .join(' · ');
  // Without address points, every estimate rests on mapped buildings alone.
  if (effects.has('unreliable')) {
    return {
      action: 'Check the number of homes before setting out tracts for these packets.',
      headline: 'Tract estimates are unreliable and may be low.',
      reasons,
    };
  }
  const estimates = effects.has('low') ? 'low' : effects.has('off') ? 'off' : null;
  return estimates
    ? {
        action: 'Allow a few extra tracts when preparing these packets.',
        headline: `Some tract estimates may be ${estimates}.`,
        reasons,
      }
    : {
        action: 'Review each packet map before printing.',
        headline: 'Some map data may be incomplete.',
        reasons,
      };
}

/** Adds the next step to the generator's cleanup warning without promising that it will work. */
export function proposalWarningGuidance(warnings: string[], canRegenerate: boolean): string[] {
  const missingAddress = warnings.some((warning) =>
    warning.includes('no usable starting address was available'),
  );
  return warnings.map((warning) => {
    if (warning !== 'Some overdue streets need a smaller cleanup packet.') return warning;
    // The generator also sends this warning when a missing address is the only obstacle.
    if (missingAddress) {
      return 'A smaller packet size cannot fix a missing starting address, but it may reach other overdue streets.';
    }
    return canRegenerate
      ? `${warning} Adding a smaller packet size and generating again may reach them.`
      : warning;
  });
}

function withoutFinalPeriod(message: string): string {
  return message.trim().replace(/\.+$/, '');
}

function responseError(body: unknown, fallback: string): Error {
  const message =
    body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
      ? withoutFinalPeriod(body.error)
      : '';
  return new Error(message || fallback);
}

function connectionError(): never {
  throw new Error('Could not reach Streetlight. Check your connection and try again');
}

function pdfFilename(response: Response): string {
  const disposition = response.headers.get('content-disposition') ?? '';
  return (
    /^attachment; filename="([a-z0-9][a-z0-9._-]{0,99}\.pdf)"$/i.exec(disposition)?.[1] ??
    'streetlight-packets.pdf'
  );
}

function saveBrowserPdf(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  try {
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    URL.revokeObjectURL(url);
  }
}

export function createPacketPreparation(options: PacketPreparationOptions) {
  const request = options.request ?? fetch;
  const savePdf = options.savePdf ?? saveBrowserPdf;
  const listeners = new Set<() => void>();
  let nextRowId = 1;
  let refreshNote = '';
  let snapshot: PacketPreparationSnapshot = {
    rows: [{ id: 0, quantity: '1', targetHomes: '30' }],
    customName: '',
    result: options.initialResult,
    confirming: false,
    finalized: null,
    operation: null,
    feedback: null,
  };
  function update(changes: Partial<PacketPreparationSnapshot>) {
    snapshot = { ...snapshot, ...changes };
    for (const listener of listeners) listener();
  }
  /** Feedback to keep when the proposals change. A generated count no longer describes them. */
  function currentFeedback() {
    const { feedback } = snapshot;
    return feedback?.operation === 'generation' && feedback.tone === 'success' ? null : feedback;
  }
  function publishResult(result: ReviewedPacketGenerationResult | null) {
    options.onResult(result);
    options.clearSelection();
    update({ result, confirming: false, finalized: null, feedback: currentFeedback() });
  }
  function requests() {
    return snapshot.rows.map(({ quantity, targetHomes }) => ({
      quantity: Number(quantity),
      targetHomes: Number(targetHomes),
    }));
  }
  async function preparePdf(target: PacketDownloadTarget) {
    update({ operation: { kind: 'downloading', target }, feedback: null });
    const parameters = new URLSearchParams(
      typeof target === 'string' ? { scope: target } : { scope: 'batch', batchId: target.batchId },
    );
    try {
      const response = await request(`/api/packets/pdf?${parameters}`).catch(connectionError);
      // A proxy can answer 200 with an HTML page, which must not be saved as the PDF.
      const isPdf = /^application\/pdf\b/i.test(response.headers.get('content-type') ?? '');
      if (!response.ok || !isPdf) {
        throw responseError(
          await response.json().catch(() => null),
          'Could not download the packet PDF',
        );
      }
      savePdf(await response.blob().catch(connectionError), pdfFilename(response));
      // The browser does not report whether the file was saved, so describe only the request.
      const nextStep =
        target === 'newest'
          ? ''
          : ' After outreach, open Packets > Reconcile and compare the sheets that remain.';
      update({
        feedback: {
          detail: `Check your browser’s downloads, then print the sheets.${nextStep}${refreshNote}`,
          headline: 'Packet PDF sent to your browser',
          operation: 'download',
          tone: 'success',
        },
      });
    } catch (error) {
      update({
        feedback: {
          detail: `${error instanceof Error ? error.message : 'Could not download the packet PDF'}. The finalized batch is still saved.${refreshNote}`,
          headline: 'Packet PDF could not be prepared',
          operation: 'download',
          retryTarget: target,
          tone: 'error',
        },
      });
    } finally {
      update({ operation: null });
    }
  }
  async function generate() {
    if (snapshot.operation) return;
    const packetRequests = requests();
    if (
      packetRequests.some(
        ({ quantity, targetHomes }) =>
          !Number.isSafeInteger(quantity) ||
          !Number.isSafeInteger(targetHomes) ||
          quantity <= 0 ||
          targetHomes <= 0,
      )
    ) {
      update({
        feedback: {
          detail: 'Enter positive whole numbers for every packet size. No request was sent.',
          headline: 'Check the packet sizes',
          operation: 'generation',
          tone: 'error',
        },
      });
      return;
    }
    update({ operation: { kind: 'generating' }, confirming: false, feedback: null });
    try {
      const response = await request('/api/packet-proposals', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requests: packetRequests }),
      }).catch(connectionError);
      const result: unknown = await response.json().catch(() => null);
      if (!response.ok || !isProposals(result)) {
        throw responseError(result, 'Could not generate packet proposals');
      }
      publishResult(result);
      refreshNote = '';
      update({
        feedback: {
          detail: `Generated ${result.proposals.length} packet proposal${result.proposals.length === 1 ? '' : 's'} for review.`,
          headline: 'Packet proposals ready',
          operation: 'generation',
          tone: 'success',
        },
      });
    } catch (error) {
      const preserved = snapshot.finalized
        ? 'Your finalized batch is still saved.'
        : snapshot.result
          ? 'Your previous proposals are still ready to review.'
          : 'Your packet sizes are still here.';
      update({
        feedback: {
          detail: `${error instanceof Error ? error.message : 'Could not generate packet proposals'}. ${preserved}`,
          headline: 'Packet proposals could not be generated',
          operation: 'generation',
          tone: 'error',
        },
      });
    } finally {
      update({ operation: null });
    }
  }
  async function finalize() {
    if (
      snapshot.operation ||
      !snapshot.result ||
      snapshot.finalized ||
      snapshot.result.proposals.length === 0
    )
      return;
    const input = {
      requests: requests(),
      proposalFingerprint: snapshot.result.proposalFingerprint,
      proposalIndexes: snapshot.result.proposalIndexes,
      customName: snapshot.customName.trim() || null,
    };
    update({ operation: { kind: 'finalizing' }, feedback: null });
    const outcome = await readMutationResult(
      () =>
        request('/api/batches/finalize', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input),
        }),
      isFinalizedBatchPayload,
    );
    if (outcome.status !== 'success') {
      update({
        operation: outcome.status === 'uncertain' ? { kind: 'uncertain' } : null,
        feedback:
          outcome.status === 'rejected'
            ? {
                detail: `${withoutFinalPeriod(outcome.message)}. Your reviewed proposals are still here.`,
                headline: 'Packet batch was not finalized',
                operation: 'finalization',
                recovery: outcome.recovery,
                requiresRegeneration: outcome.message.includes('Generate proposals again'),
                tone: 'error',
              }
            : {
                detail:
                  'Streetlight could not confirm whether the packet batch was finalized. Your reviewed proposals are still here. Reload to verify before taking another action.',
                headline: 'Could not confirm packet finalization',
                operation: 'finalization',
                recovery: outcome.recovery,
                tone: 'error',
              },
      });
      return;
    }
    const batch = outcome.value;
    update({
      finalized: batch,
      customName: '',
      confirming: false,
      operation: { kind: 'refreshing' },
    });
    refreshNote = '';
    try {
      await options.refresh(batch);
    } catch {
      refreshNote = ' Reload the page to refresh the batch totals.';
    }
    await preparePdf({ batchId: batch.id });
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    receiveResult(result: ReviewedPacketGenerationResult | null) {
      if (snapshot.operation?.kind !== 'uncertain' && result !== snapshot.result) {
        update({ result, confirming: false, feedback: currentFeedback() });
      }
    },
    updateRow(index: number, field: 'quantity' | 'targetHomes', value: string) {
      if (snapshot.operation) return;
      update({
        rows: snapshot.rows.map((row, rowIndex) =>
          rowIndex === index ? { ...row, [field]: value } : row,
        ),
      });
      publishResult(null);
    },
    addRow() {
      if (snapshot.operation) return;
      update({ rows: [...snapshot.rows, { id: nextRowId++, quantity: '1', targetHomes: '30' }] });
      publishResult(null);
    },
    removeRow(index: number) {
      if (snapshot.operation || snapshot.rows.length < 2) return;
      update({ rows: snapshot.rows.filter((_, rowIndex) => rowIndex !== index) });
      publishResult(null);
    },
    deleteProposal(index: number) {
      if (snapshot.operation || !snapshot.result || snapshot.finalized) return;
      publishResult({
        ...snapshot.result,
        proposals: snapshot.result.proposals.filter((_, proposalIndex) => proposalIndex !== index),
        proposalIndexes: snapshot.result.proposalIndexes.filter(
          (_, proposalIndex) => proposalIndex !== index,
        ),
      });
    },
    setName(customName: string) {
      if (!snapshot.operation) update({ customName });
    },
    confirm(confirming: boolean) {
      if (!snapshot.operation) update({ confirming });
    },
    generate,
    finalize,
    async download(target: PacketDownloadTarget) {
      if (!snapshot.operation) await preparePdf(target);
    },
    async retryDownload() {
      if (!snapshot.operation && snapshot.feedback?.retryTarget)
        await preparePdf(snapshot.feedback.retryTarget);
    },
  };
}
