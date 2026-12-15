import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  ReconciliationBatch,
  ReconciliationPacket,
  ReconciliationSelection,
  ReconciliationSubmission,
  ReconciliationWorkspace,
} from './reconciliation.ts';
import {
  createReconciliationWorkflow,
  type ReconciliationTransport,
  type ReconciliationWorkflow,
} from './reconciliation-workflow.ts';

function packet(
  id: string,
  status: ReconciliationPacket['status'] = 'active',
): ReconciliationPacket {
  return {
    id,
    code: id.toUpperCase(),
    kind: 'street',
    status,
    estimatedTracts: 12,
    start: { address: `${id} Road`, position: [-117.1, 33.5] },
    segments: [],
    apartment: null,
    completedOn: status === 'completed' ? '2026-08-20' : null,
    history: [],
  };
}

function workspace(
  packets: ReconciliationPacket[] = [packet('packet-a'), packet('packet-b')],
): ReconciliationWorkspace {
  const batch: ReconciliationBatch = {
    id: 'batch-a',
    name: 'August outreach',
    status: 'finalized',
    finalizedAt: '2026-08-20T12:00:00.000Z',
    packets,
    counts: {
      active: packets.filter(({ status }) => status === 'active').length,
      completed: packets.filter(({ status }) => status === 'completed').length,
      cancelled: packets.filter(({ status }) => status === 'cancelled').length,
    },
  };
  return { asOf: '2026-08-26', defaultBatchId: 'batch-a', batches: [batch], batch };
}

function transportWith(overrides: Partial<ReconciliationTransport> = {}): ReconciliationTransport {
  return {
    load: () => Promise.resolve(Response.json(workspace())),
    reconcile: () => Promise.reject(new Error('unexpected reconcile')),
    correct: () => Promise.reject(new Error('unexpected correction')),
    ...overrides,
  };
}

function ready(workflow: ReconciliationWorkflow) {
  const snapshot = workflow.getSnapshot();
  assert.equal(snapshot.kind, 'ready');
  if (snapshot.kind !== 'ready') throw new Error('workflow is not ready');
  return snapshot;
}

function workflowWith(overrides: Partial<ReconciliationTransport>) {
  return createReconciliationWorkflow({
    onAccepted: () => Promise.resolve(),
    transport: transportWith(overrides),
  });
}

test('a malformed successful load is unavailable instead of becoming accepted state', async () => {
  const transport: ReconciliationTransport = {
    load: () => Promise.resolve(Response.json({ batches: [] })),
    reconcile: () => Promise.reject(new Error('unexpected reconcile')),
    correct: () => Promise.reject(new Error('unexpected correction')),
  };
  const workflow = createReconciliationWorkflow({
    onAccepted: () => Promise.resolve(),
    transport,
  });

  await workflow.act({ kind: 'load' });

  assert.deepEqual(workflow.getSnapshot(), {
    kind: 'unavailable',
    message: 'Could not load packet reconciliation',
    signInRequired: false,
    operation: null,
    feedback: null,
  });
});

test('one workflow owns choices, exact reconciliation retry, and accepted replacement', async () => {
  const submissions: ReconciliationSubmission[] = [];
  const accepted = workspace([packet('packet-a'), packet('packet-b', 'completed')]);
  let attempts = 0;
  let acceptedNotifications = 0;
  const workflow = createReconciliationWorkflow({
    onAccepted: async () => {
      acceptedNotifications += 1;
    },
    transport: transportWith({
      reconcile: async (submission) => {
        submissions.push(structuredClone(submission));
        attempts += 1;
        return attempts === 1
          ? Response.json({ error: 'Sign in required' }, { status: 401 })
          : Response.json(accepted);
      },
    }),
  });

  await workflow.act({ kind: 'load' });
  await workflow.act({ kind: 'outcome', packetId: 'packet-a', outcome: 'still-here' });
  await workflow.act({ kind: 'outcome', packetId: 'packet-b', outcome: 'taken' });
  await workflow.act({ kind: 'review', reviewing: true });
  await workflow.act({ kind: 'confirm' });

  const rejected = workflow.getSnapshot();
  assert.equal(rejected.kind, 'ready');
  if (rejected.kind !== 'ready') return;
  assert.equal(rejected.feedback?.operation, 'confirm');
  assert.equal(rejected.feedback?.recovery, 'retry');
  assert.equal(rejected.signInRequired, true);
  assert.equal(rejected.draft.reviewing, true);
  assert.deepEqual(
    [...rejected.draft.outcomes],
    [
      ['packet-a', 'still-here'],
      ['packet-b', 'taken'],
    ],
  );

  await workflow.act({ kind: 'recover', operation: 'confirm' });

  const saved = workflow.getSnapshot();
  assert.equal(saved.kind, 'ready');
  if (saved.kind !== 'ready') return;
  assert.deepEqual(submissions, [submissions[0], submissions[0]]);
  assert.equal(acceptedNotifications, 1);
  assert.deepEqual(saved.accepted, accepted);
  assert.deepEqual([...saved.draft.outcomes], []);
  assert.equal(saved.draft.reviewing, false);
  assert.equal(saved.feedback?.headline, 'Reconciliation saved');
  assert.equal(saved.signInRequired, false);
});

test('an uncertain reconciliation locks mutations and reloads data without losing choices', async () => {
  let reconciliations = 0;
  let loads = 0;
  let coverageRefreshes = 0;
  const workflow = createReconciliationWorkflow({
    onAccepted: async () => {
      coverageRefreshes += 1;
    },
    transport: transportWith({
      load: async () => {
        loads += 1;
        return Response.json(workspace());
      },
      reconcile: async () => {
        reconciliations += 1;
        return Response.json({ unexpected: true });
      },
    }),
  });

  await workflow.act({ kind: 'load' });
  await workflow.act({ kind: 'all-outcomes', outcome: 'taken' });
  await workflow.act({ kind: 'confirm' });
  const uncertain = workflow.getSnapshot();
  assert.equal(uncertain.kind, 'ready');
  if (uncertain.kind !== 'ready') return;
  assert.equal(uncertain.feedback?.recovery, 'reload');
  assert.equal(uncertain.mutationControlsDisabled, true);

  await workflow.act({ kind: 'all-outcomes', outcome: 'discarded' });
  const blocked = workflow.getSnapshot();
  assert.equal(blocked.kind, 'ready');
  if (blocked.kind !== 'ready') return;
  assert.deepEqual(
    [...blocked.draft.outcomes],
    [
      ['packet-a', 'taken'],
      ['packet-b', 'taken'],
    ],
  );
  await workflow.act({ kind: 'recover', operation: 'confirm' });
  assert.equal(loads, 2);
  assert.equal(coverageRefreshes, 1);
  assert.equal(reconciliations, 1);
  const verified = ready(workflow);
  assert.equal(verified.mutationControlsDisabled, false);
  assert.equal(verified.draft.outcomes.size, 2);
  assert.equal(verified.draft.reviewing, false);
  assert.equal(verified.sync?.kind, 'updated');
});

test('a saved reconciliation reports completed, active, and discarded packets', async () => {
  const workflow = workflowWith({
    load: async () =>
      Response.json(workspace([packet('packet-a'), packet('packet-b'), packet('packet-c')])),
    reconcile: async () =>
      Response.json(
        workspace([
          packet('packet-a', 'completed'),
          packet('packet-b'),
          packet('packet-c', 'cancelled'),
        ]),
      ),
  });
  await workflow.act({ kind: 'load' });
  await workflow.act({ kind: 'outcome', packetId: 'packet-a', outcome: 'taken' });
  await workflow.act({ kind: 'outcome', packetId: 'packet-b', outcome: 'still-here' });
  await workflow.act({ kind: 'outcome', packetId: 'packet-c', outcome: 'discarded' });
  await workflow.act({ kind: 'confirm' });

  assert.match(
    ready(workflow).feedback?.detail ?? '',
    /^1 packet recorded as completed on .*20.*\. 1 remains active\. 1 permanently discarded\.$/,
  );
});

test('correction recovery retries the exact whole-packet undo', async () => {
  const attempts: Array<{ packetId: string; coveredOn: string | null }> = [];
  const history = workspace([packet('packet-history', 'completed')]);
  const corrected = workspace([
    { ...packet('packet-history', 'completed'), completedOn: '2026-08-19' },
  ]);
  const restored = workspace([packet('packet-history')]);
  let corrections = 0;
  const workflow = createReconciliationWorkflow({
    onAccepted: () => Promise.resolve(),
    transport: transportWith({
      load: () => Promise.resolve(Response.json(history)),
      correct: async (attempt) => {
        attempts.push({ ...attempt });
        corrections += 1;
        return corrections === 1
          ? Response.json(corrected)
          : corrections === 2
            ? Response.json({ error: 'Sign in required' }, { status: 401 })
            : Response.json(restored);
      },
    }),
  });

  await workflow.act({ kind: 'load' });
  await workflow.act({ kind: 'view', view: 'history' });
  await workflow.act({
    kind: 'correct',
    attempt: { packetId: 'packet-history', coveredOn: '2026-08-19' },
  });
  const dateChanged = workflow.getSnapshot();
  assert.equal(dateChanged.kind, 'ready');
  if (dateChanged.kind !== 'ready') return;
  assert.deepEqual(dateChanged.accepted, corrected);
  await workflow.act({
    kind: 'correct',
    attempt: { packetId: 'packet-history', coveredOn: null },
  });
  await workflow.act({
    kind: 'recover',
    operation: 'correction',
    packetId: 'packet-history',
  });

  assert.deepEqual(attempts, [
    { packetId: 'packet-history', coveredOn: '2026-08-19' },
    { packetId: 'packet-history', coveredOn: null },
    { packetId: 'packet-history', coveredOn: null },
  ]);
  const snapshot = workflow.getSnapshot();
  assert.equal(snapshot.kind, 'ready');
  if (snapshot.kind !== 'ready') return;
  assert.deepEqual(snapshot.accepted, restored);
  assert.equal(snapshot.feedback?.headline, 'Packet history updated');
  assert.equal(snapshot.feedback?.operation, 'correction');
});

test('an in-flight reconciliation prevents a second mutation', async () => {
  let finish: (response: Response) => void = () => undefined;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  let corrections = 0;
  const workflow = createReconciliationWorkflow({
    onAccepted: () => Promise.resolve(),
    transport: transportWith({
      reconcile: () => pending,
      correct: async () => {
        corrections += 1;
        return Response.json(workspace());
      },
    }),
  });
  await workflow.act({ kind: 'load' });
  await workflow.act({ kind: 'all-outcomes', outcome: 'still-here' });

  const confirmation = workflow.act({ kind: 'confirm' });
  await workflow.act({
    kind: 'correct',
    attempt: { packetId: 'packet-a', coveredOn: null },
  });
  assert.equal(corrections, 0);
  finish(Response.json(workspace()));
  await confirmation;
  assert.equal(corrections, 0);
});

test('batch details load on selection, retry the selected read, and resolve unloaded history targets', async () => {
  const active = workspace();
  assert.ok(active.batch);
  const historyBatch: ReconciliationBatch = {
    ...active.batch,
    id: 'old-batch',
    packets: [packet('old-packet', 'completed')],
    counts: { active: 0, completed: 1, cancelled: 0 },
  };
  const summaries = [
    ...active.batches,
    (({ packets: _packets, ...summary }) => summary)(historyBatch),
  ];
  const selections: ReconciliationSelection[] = [];
  let failHistory = true;
  const workflow = createReconciliationWorkflow({
    onAccepted: async () => {},
    transport: transportWith({
      load: async (selection = {}) => {
        selections.push(selection);
        if (selection.view === 'history' && failHistory) {
          failHistory = false;
          throw new TypeError('offline');
        }
        return Response.json({
          ...active,
          batches: summaries,
          batch: selection.view === 'history' ? historyBatch : active.batch,
        });
      },
    }),
  });
  await workflow.act({ kind: 'load' });
  assert.equal(selections.length, 1);
  await workflow.act({ kind: 'view', view: 'history' });
  assert.equal(workflow.getSnapshot().kind, 'unavailable');
  await workflow.act({ kind: 'recover', operation: 'load' });
  assert.deepEqual(selections[1], { view: 'history', batchId: 'old-batch' });
  assert.deepEqual(selections[2], selections[1]);
  const loaded = workflow.getSnapshot();
  assert.equal(loaded.kind, 'ready');
  if (loaded.kind !== 'ready') return;
  assert.equal(loaded.projection.batch?.id, 'old-batch');
  assert.deepEqual(
    loaded.projection.historyPackets.map(({ id }) => id),
    ['old-packet'],
  );
  await workflow.act({ kind: 'view', view: 'active' });
  await workflow.act({ kind: 'target', target: { packetId: 'old-packet' } });
  assert.deepEqual(selections.at(-1), { view: 'history', packetId: 'old-packet' });
  const target = workflow.getSnapshot();
  assert.equal(target.kind, 'ready');
  if (target.kind !== 'ready') return;
  assert.equal(target.projection.selectedPacketId, 'old-packet');
  assert.equal(target.draft.view, 'history');
});

test('confirming the last sheets loads the next active batch and keeps the accepted mutation', async () => {
  const initial = workspace();
  assert.ok(initial.batch);
  const next: ReconciliationBatch = {
    ...initial.batch,
    id: 'batch-next',
    packets: [packet('next')],
  };
  const completed = workspace([packet('packet-a', 'completed'), packet('packet-b', 'completed')]);
  const summaries = [completed.batches[0], (({ packets: _packets, ...summary }) => summary)(next)];
  let loads = 0;
  let notices = 0;
  const workflow = createReconciliationWorkflow({
    onAccepted: async () => {
      notices += 1;
    },
    transport: transportWith({
      load: async (selection) => {
        loads += 1;
        if (loads === 1) return Response.json(initial);
        assert.deepEqual(selection, { view: 'active', batchId: 'batch-next' });
        return Response.json({
          ...completed,
          defaultBatchId: next.id,
          batches: summaries,
          batch: next,
        });
      },
      reconcile: async () =>
        Response.json({ ...completed, defaultBatchId: next.id, batches: summaries }),
    }),
  });
  await workflow.act({ kind: 'load' });
  await workflow.act({ kind: 'all-outcomes', outcome: 'taken' });
  await workflow.act({ kind: 'confirm' });
  const result = workflow.getSnapshot();
  assert.equal(result.kind, 'ready');
  if (result.kind !== 'ready') return;
  assert.equal(result.projection.batch?.id, next.id);
  assert.equal(result.feedback?.headline, 'Reconciliation saved');
  assert.equal(notices, 1);
  assert.equal(loads, 2);
});

for (const operation of ['confirm', 'undo'] as const) {
  test(`${operation} stays confirmed when loading the next batch fails and is retried`, async () => {
    const initial = workspace(
      operation === 'confirm' ? [packet('packet-a')] : [packet('packet-a', 'completed')],
    );
    const saved = workspace([packet('packet-a', operation === 'confirm' ? 'completed' : 'active')]);
    const nextBatch: ReconciliationBatch = {
      ...(initial.batch as ReconciliationBatch),
      id: 'batch-next',
      packets: [packet('next', operation === 'confirm' ? 'active' : 'completed')],
    };
    const { packets: _packets, ...summary } = nextBatch;
    const batches = [...saved.batches, summary];
    let nextLoads = 0;
    let mutations = 0;
    const save = async () => {
      mutations += 1;
      return Response.json({ ...saved, batches });
    };
    const workflow = workflowWith({
      load: async (selection) => {
        if (selection?.batchId !== nextBatch.id) return Response.json(initial);
        nextLoads += 1;
        if (nextLoads === 1) throw new TypeError('offline');
        return Response.json({ ...saved, batches, batch: nextBatch });
      },
      reconcile: save,
      correct: save,
    });
    await workflow.act({ kind: 'load' });
    if (operation === 'confirm') {
      await workflow.act({ kind: 'all-outcomes', outcome: 'taken' });
      await workflow.act({ kind: 'confirm' });
    } else {
      await workflow.act({ kind: 'view', view: 'history' });
      await workflow.act({ kind: 'correct', attempt: { packetId: 'packet-a', coveredOn: null } });
    }

    const failed = workflow.getSnapshot();
    assert.equal(failed.kind, 'unavailable');
    if (failed.kind !== 'unavailable') return;
    assert.equal(failed.feedback?.tone, 'success');
    assert.equal(failed.operation, null);

    await workflow.act({ kind: 'recover', operation: 'load' });
    assert.equal(ready(workflow).projection.batch?.id, nextBatch.id);
    assert.deepEqual(ready(workflow).feedback, failed.feedback);
    assert.equal(mutations, 1);

    await workflow.act({ kind: 'load' });
    assert.equal(ready(workflow).feedback, null);
  });
}

for (const operation of ['confirm', 'correct'] as const) {
  test(`${operation} keeps mutations locked until the accepted coverage refresh finishes`, async () => {
    let finishRefresh: () => void = () => {};
    let startedRefresh: () => void = () => {};
    const refresh = new Promise<void>((resolve) => {
      finishRefresh = resolve;
    });
    const refreshStarted = new Promise<void>((resolve) => {
      startedRefresh = resolve;
    });
    let mutations = 0;
    const workflow = createReconciliationWorkflow({
      onAccepted: () => {
        startedRefresh();
        return refresh;
      },
      transport: transportWith({
        reconcile: async () => {
          mutations += 1;
          return Response.json(workspace());
        },
        correct: async () => {
          mutations += 1;
          return Response.json(workspace());
        },
      }),
    });
    await workflow.act({ kind: 'load' });
    await workflow.act({ kind: 'all-outcomes', outcome: 'still-here' });
    const pending = workflow.act(
      operation === 'confirm'
        ? { kind: 'confirm' }
        : {
            kind: 'correct',
            attempt: { packetId: 'packet-a', coveredOn: null },
          },
    );
    await refreshStarted;
    const refreshing = workflow.getSnapshot();
    assert.equal(refreshing.kind, 'ready');
    if (refreshing.kind !== 'ready') return;
    assert.equal(refreshing.mutationControlsDisabled, true);
    await workflow.act({ kind: 'correct', attempt: { packetId: 'packet-b', coveredOn: null } });
    assert.equal(mutations, 1);
    finishRefresh();
    await pending;
    const accepted = workflow.getSnapshot();
    assert.equal(accepted.kind, 'ready');
    if (accepted.kind !== 'ready') return;
    assert.equal(accepted.mutationControlsDisabled, false);
  });
}

test('reopening after finalization loads the new batch and keeps unsaved choices', async () => {
  const initial = workspace();
  assert.ok(initial.batch);
  const { packets: _packets, ...summary } = initial.batch;
  const newest = { ...summary, id: 'batch-new', finalizedAt: '2026-08-27T12:00:00.000Z' };
  let current = initial;
  const selections: ReconciliationSelection[] = [];
  const workflow = workflowWith({
    load: async (selection = {}) => {
      selections.push(selection);
      return Response.json(current);
    },
  });
  await workflow.act({ kind: 'load' });
  await workflow.act({ kind: 'outcome', packetId: 'packet-a', outcome: 'discarded' });
  current = {
    ...initial,
    asOf: '2026-08-27',
    defaultBatchId: newest.id,
    batches: [newest, ...initial.batches],
  };

  const reopening = workflow.act({ kind: 'load' });
  assert.equal(ready(workflow).sync?.kind, 'refreshing');
  await workflow.act({ kind: 'outcome', packetId: 'packet-b', outcome: 'still-here' });
  await reopening;

  assert.deepEqual(selections[1], { view: 'active', batchId: 'batch-a' });
  const reopened = ready(workflow);
  assert.deepEqual(
    reopened.projection.activeBatches.map(({ id }) => id),
    ['batch-new', 'batch-a'],
  );
  assert.equal(reopened.accepted.asOf, '2026-08-27');
  assert.equal(reopened.draft.batchId, 'batch-a');
  assert.deepEqual(
    [...reopened.draft.outcomes],
    [
      ['packet-a', 'discarded'],
      ['packet-b', 'still-here'],
    ],
  );
  assert.equal(reopened.sync, null);
});

test('reopening an empty workspace shows the first finalized batch', async () => {
  let current: ReconciliationWorkspace = { ...workspace(), batches: [], batch: null };
  const workflow = workflowWith({ load: async () => Response.json(current) });
  await workflow.act({ kind: 'load' });
  current = workspace();
  await workflow.act({ kind: 'load' });
  assert.equal(ready(workflow).projection.batch?.id, 'batch-a');
});

test('a stale conflict reloads, drops only finished packets, and submits the current batch', async () => {
  let current = workspace();
  const submissions: ReconciliationSubmission[] = [];
  const workflow = workflowWith({
    load: async () => Response.json(current),
    reconcile: async (submission) => {
      submissions.push(submission);
      return submissions.length === 1
        ? Response.json({ error: 'Reconciliation changed.' }, { status: 409 })
        : Response.json(workspace([packet('packet-a', 'completed'), packet('packet-b')]));
    },
  });
  await workflow.act({ kind: 'load' });
  await workflow.act({ kind: 'outcome', packetId: 'packet-a', outcome: 'discarded' });
  await workflow.act({ kind: 'outcome', packetId: 'packet-b', outcome: 'still-here' });
  await workflow.act({ kind: 'review', reviewing: true });
  await workflow.act({ kind: 'confirm' });
  const conflict = ready(workflow);
  assert.equal(conflict.feedback?.recovery, 'reload');
  assert.equal(conflict.mutationControlsDisabled, true);
  await workflow.act({ kind: 'confirm' });
  assert.equal(submissions.length, 1);

  current = workspace([packet('packet-a', 'completed'), packet('packet-b')]);
  await workflow.act({ kind: 'recover', operation: 'confirm' });
  const reloaded = ready(workflow);
  assert.equal(reloaded.feedback, null);
  assert.equal(reloaded.draft.reviewing, false);
  assert.deepEqual([...reloaded.draft.outcomes], [['packet-b', 'still-here']]);
  assert.equal(reloaded.sync?.kind, 'updated');

  await workflow.act({ kind: 'confirm' });
  assert.deepEqual(submissions[1], {
    batchId: 'batch-a',
    decisions: [{ packetId: 'packet-b', outcome: 'still-here' }],
  });
});

test('a failed conflict reload keeps mutations locked and choices selected', async () => {
  let loads = 0;
  const workflow = workflowWith({
    load: async () => {
      loads += 1;
      return loads === 1
        ? Response.json(workspace())
        : Response.json({ error: 'Sign in required' }, { status: 401 });
    },
    reconcile: async () => Response.json({ error: 'Changed' }, { status: 409 }),
  });
  await workflow.act({ kind: 'load' });
  await workflow.act({ kind: 'all-outcomes', outcome: 'taken' });
  await workflow.act({ kind: 'confirm' });
  await workflow.act({ kind: 'recover', operation: 'confirm' });
  const failed = ready(workflow);
  assert.equal(failed.sync?.kind, 'failed');
  assert.equal(failed.signInRequired, true);
  assert.equal(failed.mutationControlsDisabled, true);
  assert.equal(failed.draft.outcomes.size, 2);
});

test('review rereads the batch and returns to the list when packets changed', async () => {
  let current = workspace();
  const workflow = workflowWith({ load: async () => Response.json(current) });
  await workflow.act({ kind: 'load' });
  await workflow.act({ kind: 'all-outcomes', outcome: 'taken' });
  current = { ...workspace(), asOf: '2026-08-27' };
  await workflow.act({ kind: 'review', reviewing: true });
  assert.equal(ready(workflow).draft.reviewing, true);
  assert.equal(ready(workflow).accepted.asOf, '2026-08-27');

  await workflow.act({ kind: 'review', reviewing: false });
  current = workspace([packet('packet-a', 'cancelled'), packet('packet-b')]);
  await workflow.act({ kind: 'review', reviewing: true });
  const changed = ready(workflow);
  assert.equal(changed.draft.reviewing, false);
  assert.equal(changed.sync?.kind, 'updated');
  assert.deepEqual([...changed.draft.outcomes], [['packet-b', 'taken']]);
});

test('the saved message reports the recorded date, not the date loaded before midnight', async () => {
  const recorded = (id: string) => ({ ...packet(id, 'completed'), completedOn: '2026-08-27' });
  const workflow = workflowWith({
    // An idempotent replay can report a later current date than the recorded coverage date.
    reconcile: async () =>
      Response.json({
        ...workspace([recorded('packet-a'), recorded('packet-b')]),
        asOf: '2026-08-28',
      }),
  });
  await workflow.act({ kind: 'load' });
  await workflow.act({ kind: 'all-outcomes', outcome: 'taken' });
  await workflow.act({ kind: 'confirm' });
  assert.match(ready(workflow).feedback?.detail ?? '', /27/);
  assert.doesNotMatch(ready(workflow).feedback?.detail ?? '', /26,|28/);
});

test('a refresh that started before a save cannot replace the saved result', async () => {
  let finish: (response: Response) => void = () => undefined;
  let loads = 0;
  const workflow = workflowWith({
    load: () => {
      loads += 1;
      return loads === 1
        ? Promise.resolve(Response.json(workspace([packet('packet-a', 'completed')])))
        : new Promise((resolve) => {
            finish = resolve;
          });
    },
    correct: async () => Response.json(workspace([packet('packet-a')])),
  });
  await workflow.act({ kind: 'load' });
  const refresh = workflow.act({ kind: 'load' });
  await workflow.act({ kind: 'correct', attempt: { packetId: 'packet-a', coveredOn: null } });
  finish(Response.json(workspace([packet('packet-a', 'completed')])));
  await refresh;
  assert.equal(ready(workflow).accepted.batch?.packets[0]?.status, 'active');
  assert.equal(ready(workflow).sync, null);
});

test('viewing history keeps unsaved active choices', async () => {
  const workflow = workflowWith({
    load: async () =>
      Response.json(workspace([packet('packet-a'), packet('packet-old', 'completed')])),
  });
  await workflow.act({ kind: 'load' });
  await workflow.act({ kind: 'outcome', packetId: 'packet-a', outcome: 'still-here' });
  await workflow.act({ kind: 'view', view: 'history' });
  await workflow.act({ kind: 'view', view: 'active' });
  assert.deepEqual([...ready(workflow).draft.outcomes], [['packet-a', 'still-here']]);
});

test('a conflicting correction offers a reload instead of repeating the request', async () => {
  let corrections = 0;
  let loads = 0;
  const workflow = workflowWith({
    load: async () => {
      loads += 1;
      return Response.json(workspace([packet('packet-a', 'completed')]));
    },
    correct: async () => {
      corrections += 1;
      return Response.json({ error: 'Packet is not completed' }, { status: 409 });
    },
  });
  await workflow.act({ kind: 'load' });
  await workflow.act({ kind: 'correct', attempt: { packetId: 'packet-a', coveredOn: null } });
  assert.equal(ready(workflow).feedback?.recovery, 'reload');
  await workflow.act({ kind: 'recover', operation: 'correction', packetId: 'packet-a' });
  assert.equal(corrections, 1);
  assert.equal(loads, 2);
  assert.equal(ready(workflow).feedback, null);
});
