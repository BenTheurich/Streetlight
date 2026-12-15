import {
  type CorrectionAttempt,
  isReconciliationWorkspacePayload,
  type ReconciliationCorrectionFeedback,
  readMutationResult,
  reconciliationMutationControlsDisabled,
} from './operation-state.ts';
import {
  projectReconciliation,
  type ReconciliationHistoryTarget,
  type ReconciliationOutcome,
  type ReconciliationProjection,
  type ReconciliationSelection,
  type ReconciliationSubmission,
  type ReconciliationView,
  type ReconciliationWorkspace,
} from './reconciliation.ts';

export type ReconciliationOperation =
  | { kind: 'confirm' }
  | { kind: 'correction'; attempt: CorrectionAttempt };

type ReconciliationFeedbackBase = {
  detail: string;
  headline: string;
  recovery?: 'retry' | 'reload';
  tone: 'error' | 'success';
};

export type ReconciliationFeedback =
  | (ReconciliationFeedbackBase & { operation: 'confirm' })
  | ReconciliationCorrectionFeedback;

export type ReconciliationDraft = {
  batchId: string | null;
  outcomes: ReadonlyMap<string, ReconciliationOutcome>;
  selectedPacketId: string | null;
  editingPacketId: string | null;
  view: ReconciliationView;
  reviewing: boolean;
};

export type ReconciliationSync =
  | { kind: 'refreshing' }
  | { kind: 'failed' }
  | { kind: 'updated'; detail: string };

// A saved change stays reportable while the read that follows it is loading or has failed.
type ReconciliationMutationStatus = {
  operation: ReconciliationOperation | null;
  feedback: ReconciliationFeedback | null;
};

export type ReconciliationWorkflowSnapshot =
  | { kind: 'idle' }
  | (ReconciliationMutationStatus & { kind: 'loading' })
  | (ReconciliationMutationStatus & {
      kind: 'unavailable';
      message: string;
      signInRequired: boolean;
    })
  | (ReconciliationMutationStatus & {
      kind: 'ready';
      accepted: ReconciliationWorkspace;
      draft: ReconciliationDraft;
      projection: ReconciliationProjection;
      sync: ReconciliationSync | null;
      signInRequired: boolean;
      mutationControlsDisabled: boolean;
    });

export type ReconciliationAction =
  | { kind: 'load' }
  | { kind: 'target'; target: ReconciliationHistoryTarget }
  | { kind: 'view'; view: ReconciliationView }
  | { kind: 'batch'; batchId: string }
  | { kind: 'outcome'; packetId: string; outcome: ReconciliationOutcome }
  | { kind: 'all-outcomes'; outcome: ReconciliationOutcome }
  | { kind: 'select-packet'; packetId: string }
  | { kind: 'edit-packet'; packetId: string }
  | { kind: 'review'; reviewing: boolean }
  | { kind: 'confirm' }
  | { kind: 'correct'; attempt: CorrectionAttempt }
  | { kind: 'recover'; operation: 'load' | 'confirm' | 'correction'; packetId?: string };

export type ReconciliationTransport = {
  load: (selection?: ReconciliationSelection) => Promise<Response>;
  reconcile: (submission: ReconciliationSubmission) => Promise<Response>;
  correct: (attempt: CorrectionAttempt) => Promise<Response>;
};

export type ReconciliationWorkflow = Readonly<{
  getSnapshot: () => ReconciliationWorkflowSnapshot;
  subscribe: (listener: () => void) => () => void;
  act: (action: ReconciliationAction) => Promise<void>;
}>;

type WorkflowOptions = {
  onAccepted: () => Promise<void>;
  transport?: ReconciliationTransport;
};

type InternalState = {
  load: 'idle' | 'loading' | 'unavailable' | 'ready';
  loadError: string;
  accepted: ReconciliationWorkspace | null;
  draft: ReconciliationDraft;
  operation: ReconciliationOperation | null;
  feedback: ReconciliationFeedback | null;
  sync: ReconciliationSync | null;
  signInRequired: boolean;
};

type ConfirmationAttempt = {
  submission: ReconciliationSubmission;
  review: ReconciliationProjection['review'];
};

function browserTransport(): ReconciliationTransport {
  const request = (init?: RequestInit) => fetch('/api/reconciliation', init);
  return {
    load: (selection = {}) => {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(selection))
        if (value !== undefined) query.set(key, value);
      return fetch(`/api/reconciliation?${query}`);
    },
    reconcile: (submission) =>
      request({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(submission),
      }),
    correct: (attempt) =>
      request({
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(attempt),
      }),
  };
}

function initialDraft(): ReconciliationDraft {
  return {
    batchId: null,
    outcomes: new Map(),
    selectedPacketId: null,
    editingPacketId: null,
    view: 'active',
    reviewing: false,
  };
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(
    new Date(`${value}T00:00:00Z`),
  );
}

// The server chooses the coverage date when it saves, and an idempotent replay keeps the date
// from the first save, so report what was recorded instead of the date loaded before confirming.
function recordedDate(workspace: ReconciliationWorkspace, packetIds: string[]): string | null {
  const dates = new Set(
    workspace.batch?.packets
      .filter(({ id }) => packetIds.includes(id))
      .map(({ completedOn }) => completedOn),
  );
  return dates.size === 1 ? ([...dates][0] ?? null) : null;
}

const keptChoices =
  'Choices for sheets that are still active were kept. Check the list before you continue.';

export function createReconciliationWorkflow(options: WorkflowOptions): ReconciliationWorkflow {
  const transport = options.transport ?? browserTransport();
  const listeners = new Set<() => void>();
  const state: InternalState = {
    load: 'idle',
    loadError: '',
    accepted: null,
    draft: initialDraft(),
    operation: null,
    feedback: null,
    sync: null,
    signInRequired: false,
  };
  let snapshot: ReconciliationWorkflowSnapshot = { kind: 'idle' };
  let confirmationRetry: ConfirmationAttempt | null = null;
  let correctionRetry: CorrectionAttempt | null = null;
  let lastSelection: ReconciliationSelection = { view: 'active' };
  // Any newer read or mutation makes an in-flight background refresh obsolete.
  let revision = 0;

  function buildSnapshot(): ReconciliationWorkflowSnapshot {
    if (state.load === 'idle') return { kind: 'idle' };
    const { operation, feedback } = state;
    if (state.load === 'loading') return { kind: 'loading', operation, feedback };
    if (state.load === 'unavailable' || !state.accepted) {
      return {
        kind: 'unavailable',
        message: state.loadError || 'Could not load packet reconciliation',
        signInRequired: state.signInRequired,
        operation,
        feedback,
      };
    }
    return {
      kind: 'ready',
      accepted: state.accepted,
      draft: state.draft,
      projection: projectReconciliation(state.accepted, {
        batchId: state.draft.batchId,
        outcomes: state.draft.outcomes,
        selectedPacketId: state.draft.selectedPacketId,
        view: state.draft.view,
      }),
      operation,
      feedback,
      sync: state.sync,
      signInRequired: state.signInRequired,
      mutationControlsDisabled: reconciliationMutationControlsDisabled(
        state.operation !== null,
        state.feedback?.recovery,
      ),
    };
  }

  function publish(): void {
    snapshot = buildSnapshot();
    for (const listener of listeners) listener();
  }

  async function request(send: () => Promise<Response>) {
    let status = 0;
    const result = await readMutationResult(async () => {
      const response = await send();
      status = response.status;
      return response;
    }, isReconciliationWorkspacePayload);
    if (status !== 0) state.signInRequired = status === 401;
    return { result, status };
  }

  async function read(selection: ReconciliationSelection) {
    const response = await request(() => transport.load(selection));
    return response.status === 404 && selection.batchId
      ? request(() => transport.load({ view: selection.view }))
      : response;
  }

  // Unsaved choices survive every accepted read except for packets that are no longer active.
  function accept(workspace: ReconciliationWorkspace): void {
    const previous = state.accepted?.batch;
    const outcomes = new Map(state.draft.outcomes);
    if (
      previous &&
      !workspace.batches.some(({ id, counts }) => id === previous.id && counts.active > 0)
    ) {
      for (const { id } of previous.packets) outcomes.delete(id);
    }
    for (const { id, status } of workspace.batch?.packets ?? []) {
      if (status !== 'active') outcomes.delete(id);
    }
    state.accepted = workspace;
    state.draft = { ...state.draft, outcomes };
  }

  function resetDraft(workspace: ReconciliationWorkspace, view = state.draft.view): void {
    clearConfirmationFailure();
    const projection = projectReconciliation(workspace, {
      batchId: state.draft.batchId,
      outcomes: state.draft.outcomes,
      selectedPacketId: null,
      view,
    });
    state.draft = {
      batchId: projection.batchId,
      outcomes: state.draft.outcomes,
      selectedPacketId: null,
      editingPacketId: null,
      view: projection.view,
      reviewing: false,
    };
  }

  function clearConfirmationFailure(): void {
    if (state.feedback?.operation !== 'confirm' || state.feedback.tone !== 'error') return;
    state.feedback = null;
    confirmationRetry = null;
  }

  async function load(selection = lastSelection, force = false): Promise<void> {
    if (state.load === 'loading' || (state.load === 'ready' && !force)) return;
    revision += 1;
    lastSelection = selection;
    // Retrying a failed read keeps the confirmation of the change that was saved before it.
    if (state.load !== 'unavailable') state.feedback = null;
    confirmationRetry = null;
    correctionRetry = null;
    state.load = 'loading';
    state.sync = null;
    state.loadError = '';
    publish();
    const { result } = await read(selection);
    if (result.status !== 'success') {
      state.load = 'unavailable';
      state.loadError =
        result.status === 'rejected' ? result.message : 'Could not load packet reconciliation';
      publish();
      return;
    }
    state.load = 'ready';
    accept(result.value);
    resetDraft(result.value, selection.view ?? state.draft.view);
    if (selection.packetId) {
      const target = projectReconciliation(result.value, {
        ...state.draft,
        historyTarget: { packetId: selection.packetId },
      }).targetSelection;
      if (target)
        state.draft = {
          ...state.draft,
          batchId: target.batchId,
          selectedPacketId: target.packetId,
          view: 'history',
        };
    }
    publish();
  }

  async function refresh(): Promise<'unchanged' | 'changed' | 'failed'> {
    if (!state.accepted || state.operation) return 'failed';
    revision += 1;
    const current = revision;
    state.sync = { kind: 'refreshing' };
    publish();
    const { view, batchId } = state.draft;
    const { result } = await read({ view, batchId: batchId ?? undefined });
    if (current !== revision) return 'failed';
    if (result.status !== 'success') {
      state.sync = { kind: 'failed' };
      state.draft = { ...state.draft, reviewing: false };
      publish();
      return 'failed';
    }

    const recovering = state.feedback?.recovery === 'reload' ? state.feedback.operation : null;
    const before = projectReconciliation(state.accepted, state.draft).activePackets;
    const hadChoices = before.some(({ id }) => state.draft.outcomes.has(id));
    accept(result.value);
    const projection = projectReconciliation(result.value, state.draft);
    const activeIds = new Set(projection.activePackets.map(({ id }) => id));
    const changed = before.length !== activeIds.size || before.some(({ id }) => !activeIds.has(id));
    state.draft = {
      ...state.draft,
      batchId: projection.batchId,
      selectedPacketId: projection.selectedPacketId,
      reviewing: state.draft.reviewing && !changed && !recovering,
    };
    if (changed) clearConfirmationFailure();
    if (recovering) {
      state.feedback = null;
      confirmationRetry = null;
      correctionRetry = null;
    }
    state.sync = null;
    await loadSelectedBatch();
    if (recovering === 'confirm' || (changed && hadChoices)) {
      state.sync = { kind: 'updated', detail: keptChoices };
    }
    publish();
    if (recovering) {
      // The unconfirmed or conflicting change may also have altered coverage.
      try {
        await options.onAccepted();
      } catch {
        state.sync = {
          kind: 'updated',
          detail: 'Reload the page to refresh the coverage map.',
        };
        publish();
      }
    }
    return changed ? 'changed' : 'unchanged';
  }

  async function loadSelectedBatch(): Promise<void> {
    if (!state.accepted) return;
    const projection = projectReconciliation(state.accepted, state.draft);
    if (projection.batchId && !projection.batch) {
      await load({ view: state.draft.view, batchId: projection.batchId }, true);
    }
  }

  async function notifyAccepted(feedback: ReconciliationFeedback): Promise<void> {
    try {
      await options.onAccepted();
      state.feedback = feedback;
    } catch {
      state.feedback = {
        ...feedback,
        detail: `${feedback.detail} Reload the page to refresh the coverage map.`,
      };
    }
    state.operation = null;
    publish();
  }

  async function reconcile(attempt: ConfirmationAttempt): Promise<void> {
    if (state.operation || state.feedback?.recovery === 'reload') return;
    revision += 1;
    confirmationRetry = attempt;
    state.operation = { kind: 'confirm' };
    state.feedback = null;
    state.sync = null;
    publish();
    const { result, status } = await request(() => transport.reconcile(attempt.submission));
    if (result.status !== 'success') {
      const stale = status === 404 || status === 409;
      state.operation = null;
      state.feedback =
        result.status === 'rejected'
          ? {
              detail: stale
                ? 'These packets changed after you loaded them. Reload the packets and review them again. Choices for sheets that are still active will be kept.'
                : status === 401
                  ? 'Your session ended. Your packet choices are still selected. Sign in using the new tab, then return here and try again.'
                  : `${result.message}. Your packet choices are still selected.`,
              headline: 'Reconciliation was not saved',
              operation: 'confirm',
              recovery: stale ? 'reload' : result.recovery,
              tone: 'error',
            }
          : {
              detail:
                'Streetlight could not confirm whether the reconciliation was saved. Reload the packets to check before trying again. Choices for sheets that are still active will be kept.',
              headline: 'Could not confirm reconciliation',
              operation: 'confirm',
              recovery: result.recovery,
              tone: 'error',
            };
      publish();
      return;
    }

    const outcomes = new Map(state.draft.outcomes);
    for (const { packetId } of attempt.submission.decisions) outcomes.delete(packetId);
    state.draft = { ...state.draft, outcomes };
    accept(result.value);
    resetDraft(result.value);
    await loadSelectedBatch();
    confirmationRetry = null;
    correctionRetry = null;
    publish();
    const { complete, active, cancel } = attempt.review;
    const coveredOn = recordedDate(result.value, complete);
    await notifyAccepted({
      detail: [
        `${complete.length} ${complete.length === 1 ? 'packet' : 'packets'} recorded as completed${coveredOn ? ` on ${formatDate(coveredOn)}` : ''}.`,
        `${active.length} ${active.length === 1 ? 'remains' : 'remain'} active.`,
        ...(cancel.length > 0 ? [`${cancel.length} permanently discarded.`] : []),
      ].join(' '),
      headline: 'Reconciliation saved',
      operation: 'confirm',
      tone: 'success',
    });
  }

  async function correct(attempt: CorrectionAttempt): Promise<void> {
    if (state.operation || state.feedback?.recovery === 'reload') return;
    revision += 1;
    correctionRetry = attempt;
    state.operation = { kind: 'correction', attempt };
    state.feedback = null;
    state.sync = null;
    publish();
    const { result, status } = await request(() => transport.correct(attempt));
    if (result.status !== 'success') {
      const stale = status === 404 || status === 409;
      state.operation = null;
      state.feedback =
        result.status === 'rejected'
          ? {
              detail:
                status === 401
                  ? 'Your session ended. Saved reconciliation history is unchanged. Sign in using the new tab, then return here and try again.'
                  : `${result.message}. Saved reconciliation history is unchanged.${stale ? ' Reload the packets before trying again.' : ''}`,
              headline: 'Packet history was not changed',
              attempt,
              operation: 'correction',
              recovery: stale ? 'reload' : result.recovery,
              tone: 'error',
            }
          : {
              detail:
                'Streetlight could not confirm whether packet history changed. Reload the packets to check the saved history before trying again.',
              headline: 'Could not confirm packet history',
              attempt,
              operation: 'correction',
              recovery: result.recovery,
              tone: 'error',
            };
      publish();
      return;
    }

    accept(result.value);
    resetDraft(result.value);
    await loadSelectedBatch();
    confirmationRetry = null;
    correctionRetry = null;
    publish();
    await notifyAccepted({
      detail: attempt.coveredOn === null ? 'Packet completion was undone.' : 'Packet date changed.',
      headline: 'Packet history updated',
      attempt,
      operation: 'correction',
      tone: 'success',
    });
  }

  async function recover(operation: 'load' | 'confirm' | 'correction', packetId?: string) {
    if (operation === 'load') {
      await load();
      return;
    }
    if (operation === 'confirm' && state.feedback?.operation === 'confirm') {
      if (state.feedback.recovery === 'reload') await refresh();
      else if (confirmationRetry) await reconcile(confirmationRetry);
      return;
    }
    if (
      operation === 'correction' &&
      state.feedback?.operation === 'correction' &&
      state.feedback.attempt.packetId === packetId
    ) {
      if (state.feedback.recovery === 'reload') await refresh();
      else if (correctionRetry) await correct(correctionRetry);
    }
  }

  async function act(action: ReconciliationAction): Promise<void> {
    if (action.kind === 'load') {
      if (state.operation) return;
      if (state.feedback?.tone === 'success') state.feedback = null;
      if (state.load !== 'ready') return load();
      await refresh();
      return;
    }
    if (action.kind === 'recover') return recover(action.operation, action.packetId);
    if (snapshot.kind !== 'ready') return;

    if (action.kind === 'confirm') {
      if (state.sync?.kind === 'refreshing') return;
      const attempt = snapshot.projection.submission
        ? {
            submission: snapshot.projection.submission,
            review: snapshot.projection.review,
          }
        : null;
      if (attempt) await reconcile(attempt);
      return;
    }
    if (action.kind === 'correct') return correct(action.attempt);
    if (snapshot.mutationControlsDisabled) return;
    if (state.sync?.kind === 'updated') state.sync = null;

    if (action.kind === 'target') {
      const target = projectReconciliation(snapshot.accepted, {
        batchId: null,
        historyTarget: action.target,
        outcomes: new Map(),
        selectedPacketId: null,
        view: 'history',
      }).targetSelection;
      if (!target) return load({ view: 'history', packetId: action.target.packetId }, true);
      state.draft = {
        batchId: target.batchId,
        outcomes: state.draft.outcomes,
        selectedPacketId: target.packetId,
        editingPacketId: null,
        view: 'history',
        reviewing: false,
      };
      clearConfirmationFailure();
    } else if (action.kind === 'view') {
      resetDraft(snapshot.accepted, action.view);
      await loadSelectedBatch();
    } else if (action.kind === 'batch') {
      state.draft = {
        ...state.draft,
        batchId: action.batchId,
        selectedPacketId: null,
        editingPacketId: null,
        reviewing: false,
      };
      clearConfirmationFailure();
      await loadSelectedBatch();
    } else if (action.kind === 'outcome') {
      const outcomes = new Map(state.draft.outcomes);
      outcomes.set(action.packetId, action.outcome);
      state.draft = { ...state.draft, outcomes, reviewing: false };
      clearConfirmationFailure();
    } else if (action.kind === 'all-outcomes') {
      state.draft = {
        ...state.draft,
        outcomes: new Map([
          ...state.draft.outcomes,
          ...snapshot.projection.activePackets.map(({ id }) => [id, action.outcome] as const),
        ]),
        reviewing: false,
      };
      clearConfirmationFailure();
    } else if (action.kind === 'select-packet') {
      state.draft = {
        ...state.draft,
        selectedPacketId: state.draft.selectedPacketId === action.packetId ? null : action.packetId,
      };
    } else if (action.kind === 'edit-packet') {
      state.draft = {
        ...state.draft,
        editingPacketId: state.draft.editingPacketId === action.packetId ? null : action.packetId,
      };
      // Reading again keeps the latest selectable date correct after midnight.
      if (state.draft.editingPacketId) await refresh();
    } else if (action.kind === 'review') {
      if (!action.reviewing) {
        state.draft = { ...state.draft, reviewing: false };
      } else if ((await refresh()) === 'unchanged' && state.accepted) {
        const { submission } = projectReconciliation(state.accepted, state.draft);
        state.draft = { ...state.draft, reviewing: submission !== null };
      }
    }
    publish();
  }

  return Object.freeze({
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    act,
  });
}
