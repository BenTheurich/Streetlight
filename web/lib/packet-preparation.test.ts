import assert from 'node:assert/strict';
import test from 'node:test';
import type { FinalizedBatch } from './packet-finalization.ts';
import {
  createPacketPreparation,
  importWarningGuidance,
  proposalWarningGuidance,
} from './packet-preparation.ts';

const proposal = {
  targetHomes: 30,
  estimatedHomes: 30,
  coverageClass: 'red' as const,
  segments: [
    {
      id: 'segment-a',
      estimatedHomes: 30,
      geometry: {
        type: 'LineString' as const,
        coordinates: [
          [0, 0],
          [0, 0.01],
        ] as [number, number][],
      },
    },
  ],
  start: { address: '1 Main Street', position: [0, 0] as [number, number] },
  streetNames: ['Main Street'],
};
const proposals = {
  proposals: [proposal],
  warnings: [],
  proposalFingerprint: 'a'.repeat(64),
  proposalIndexes: [0],
};
const batch: FinalizedBatch = {
  id: 'batch-a',
  name: 'Batch A',
  finalizedAt: '2026-09-05T00:00:00Z',
  packetCount: 1,
  estimatedHomes: 30,
  packets: [{ ...proposal, id: 'packet-a', code: 'A-001' }],
};

const pdfResponse = (headers: Record<string, string> = {}) =>
  new Response('pdf', { headers: { 'content-type': 'application/pdf', ...headers } });

function setup(request: typeof fetch, refresh = async (_batch: FinalizedBatch) => {}) {
  const published: unknown[] = [];
  const saved: Blob[] = [];
  const filenames: string[] = [];
  const workflow = createPacketPreparation({
    initialResult: proposals,
    request,
    refresh,
    onResult: (value) => published.push(value),
    clearSelection: () => {},
    savePdf: (blob, filename) => {
      saved.push(blob);
      filenames.push(filename);
    },
  });
  return { workflow, published, saved, filenames };
}

test('finalization, refresh failure, failed PDF and retry preserve the finalized batch identity', async () => {
  const urls: string[] = [];
  const bodies: unknown[] = [];
  let pdfFails = true;
  const { workflow, saved } = setup(
    async (url, init) => {
      urls.push(String(url));
      if (String(url) === '/api/batches/finalize') {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json(batch);
      }
      if (pdfFails)
        return Response.json({ error: 'Could not render packet maps' }, { status: 502 });
      return pdfResponse();
    },
    async () => {
      throw new Error('Coverage refresh failed');
    },
  );
  workflow.setName('  Sunday  ');
  await workflow.finalize();
  assert.deepEqual(bodies, [
    {
      requests: [{ quantity: 1, targetHomes: 30 }],
      proposalFingerprint: proposals.proposalFingerprint,
      proposalIndexes: [0],
      customName: 'Sunday',
    },
  ]);
  assert.equal(workflow.getSnapshot().finalized?.id, 'batch-a');
  assert.match(workflow.getSnapshot().feedback?.detail ?? '', /Reload the page to refresh/);
  assert.deepEqual(workflow.getSnapshot().feedback?.retryTarget, { batchId: 'batch-a' });
  pdfFails = false;
  await workflow.retryDownload();
  assert.deepEqual(urls, [
    '/api/batches/finalize',
    '/api/packets/pdf?scope=batch&batchId=batch-a',
    '/api/packets/pdf?scope=batch&batchId=batch-a',
  ]);
  assert.equal(saved.length, 1);
  assert.match(workflow.getSnapshot().feedback?.detail ?? '', /Reload the page to refresh/);
  await workflow.download('newest');
  await workflow.download('active');
  assert.deepEqual(urls.slice(-2), [
    '/api/packets/pdf?scope=newest',
    '/api/packets/pdf?scope=active',
  ]);
});

test('uncertain finalization locks every later request and preserves reviewed proposals', async () => {
  let requests = 0;
  const { workflow } = setup(async () => {
    requests += 1;
    throw new Error('Connection lost');
  });
  await workflow.finalize();
  assert.equal(workflow.getSnapshot().operation?.kind, 'uncertain');
  workflow.receiveResult(null);
  workflow.updateRow(0, 'quantity', '3');
  workflow.addRow();
  workflow.deleteProposal(0);
  await workflow.generate();
  await workflow.finalize();
  await workflow.download('newest');
  assert.equal(requests, 1);
  assert.equal(workflow.getSnapshot().result, proposals);
  assert.equal(workflow.getSnapshot().rows[0].quantity, '1');
});

test('the workflow locks synchronously throughout finalization, refresh and PDF preparation', async () => {
  let finishRefresh = () => {};
  const refresh = new Promise<void>((resolve) => {
    finishRefresh = resolve;
  });
  const urls: string[] = [];
  const { workflow } = setup(
    async (url) => {
      urls.push(String(url));
      return String(url).endsWith('/finalize') ? Response.json(batch) : pdfResponse();
    },
    () => refresh,
  );
  const operation = workflow.finalize();
  await workflow.finalize();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(workflow.getSnapshot().operation?.kind, 'refreshing');
  await workflow.generate();
  await workflow.download('active');
  assert.deepEqual(urls, ['/api/batches/finalize']);
  finishRefresh();
  await operation;
  assert.equal(workflow.getSnapshot().operation, null);
  assert.equal(urls.length, 2);
});

test('generation rejects malformed responses, retains review on failure, and invalidates it on edit', async () => {
  const { workflow, published } = setup(async () => Response.json({ proposals: [{}] }));
  await workflow.generate();
  assert.equal(workflow.getSnapshot().result, proposals);
  assert.equal(workflow.getSnapshot().feedback?.tone, 'error');
  workflow.updateRow(0, 'quantity', '2');
  assert.equal(workflow.getSnapshot().result, null);
  assert.equal(published.at(-1), null);
});

test('a rejected finalization can regenerate and selection indexes remain the reviewed identities', async () => {
  const { workflow } = setup(async (url) =>
    String(url).endsWith('/finalize')
      ? Response.json({ error: 'Generate proposals again' }, { status: 409 })
      : Response.json({ ...proposals, proposals: [proposal, proposal], proposalIndexes: [0, 1] }),
  );
  await workflow.finalize();
  assert.equal(workflow.getSnapshot().operation, null);
  assert.equal(workflow.getSnapshot().feedback?.requiresRegeneration, true);
  await workflow.generate();
  workflow.deleteProposal(0);
  assert.deepEqual(workflow.getSnapshot().result?.proposalIndexes, [1]);
});

test('deleting a proposal clears only the outdated generated count', async () => {
  let generated = true;
  const { workflow } = setup(async (url) => {
    if (String(url).endsWith('/finalize'))
      return Response.json({ error: 'Generate proposals again' }, { status: 409 });
    if (String(url) !== '/api/packet-proposals')
      return Response.json({ error: 'Could not render packet maps' }, { status: 502 });
    return generated
      ? Response.json({
          ...proposals,
          proposals: [proposal, proposal, proposal],
          proposalIndexes: [0, 1, 2],
        })
      : Response.json({ error: 'Could not generate' }, { status: 503 });
  });
  await workflow.generate();
  assert.match(workflow.getSnapshot().feedback?.detail ?? '', /Generated 3/);
  workflow.deleteProposal(0);
  assert.equal(workflow.getSnapshot().feedback, null);
  assert.deepEqual(workflow.getSnapshot().result?.proposalIndexes, [1, 2]);

  generated = false;
  const failures = [
    () => workflow.generate(),
    () => workflow.finalize(),
    () => workflow.download('newest'),
    () => workflow.download({ batchId: 'batch-a' }),
  ];
  for (const fail of failures) {
    generated = true;
    await workflow.generate();
    generated = false;
    await fail();
    const { feedback } = workflow.getSnapshot();
    assert.equal(feedback?.tone, 'error');
    workflow.deleteProposal(0);
    assert.equal(workflow.getSnapshot().result?.proposals.length, 2);
    assert.equal(workflow.getSnapshot().feedback, feedback);
  }
  assert.deepEqual(workflow.getSnapshot().feedback?.retryTarget, { batchId: 'batch-a' });
});

test('row edits and replaced proposals clear only the outdated generated count', async () => {
  let respond = async () => Response.json(proposals);
  const { workflow } = setup(async () => respond());
  const changes = [
    () => workflow.updateRow(0, 'quantity', '2'),
    () => workflow.updateRow(0, 'targetHomes', '45'),
    () => workflow.addRow(),
    () => workflow.removeRow(1),
    () => workflow.receiveResult(null),
  ];
  for (const change of changes) {
    respond = async () => Response.json(proposals);
    await workflow.generate();
    const generated = workflow.getSnapshot();
    assert.match(generated.feedback?.detail ?? '', /Generated 1/);
    // The parent passes the same proposals back after each generation.
    workflow.receiveResult(generated.result);
    assert.equal(workflow.getSnapshot(), generated);
    change();
    assert.equal(workflow.getSnapshot().result, null);
    assert.equal(workflow.getSnapshot().feedback, null);
  }

  respond = async () => Response.json({ error: 'Could not complete' }, { status: 503 });
  const failures = [() => workflow.generate(), () => workflow.download({ batchId: 'batch-a' })];
  for (const fail of failures) {
    await fail();
    const { feedback } = workflow.getSnapshot();
    assert.equal(feedback?.tone, 'error');
    workflow.receiveResult(proposals);
    for (const change of changes) {
      change();
      assert.equal(workflow.getSnapshot().feedback, feedback);
    }
  }
  assert.deepEqual(workflow.getSnapshot().feedback?.retryTarget, { batchId: 'batch-a' });

  workflow.receiveResult(proposals);
  respond = async () => Promise.reject(new TypeError('connection lost'));
  await workflow.finalize();
  const uncertain = workflow.getSnapshot();
  assert.equal(uncertain.operation?.kind, 'uncertain');
  for (const change of changes) change();
  assert.equal(workflow.getSnapshot(), uncertain);
});

test('parent proposal echoes preserve the review and region changes retain saved PDF recovery', async () => {
  const { workflow } = setup(async (url) =>
    String(url).endsWith('/finalize')
      ? Response.json(batch)
      : Response.json({ error: 'Could not render packet maps' }, { status: 502 }),
  );
  workflow.confirm(true);
  const review = workflow.getSnapshot();
  workflow.receiveResult(proposals);
  assert.equal(workflow.getSnapshot(), review);
  await workflow.finalize();
  workflow.receiveResult(null);
  assert.equal(workflow.getSnapshot().result, null);
  assert.equal(workflow.getSnapshot().finalized?.id, batch.id);
  assert.deepEqual(workflow.getSnapshot().feedback?.retryTarget, { batchId: batch.id });
});

test('a finalized batch is read-only and its custom name cannot carry into the next batch', async () => {
  const names: unknown[] = [];
  const { workflow } = setup(async (url, init) => {
    if (String(url).endsWith('/finalize')) {
      names.push(JSON.parse(String(init?.body)).customName);
      return Response.json(batch);
    }
    return String(url) === '/api/packet-proposals' ? Response.json(proposals) : pdfResponse();
  });
  workflow.setName('Easter outreach');
  await workflow.finalize();
  assert.equal(workflow.getSnapshot().customName, '');
  workflow.deleteProposal(0);
  assert.equal(workflow.getSnapshot().finalized?.id, batch.id);
  assert.equal(workflow.getSnapshot().result?.proposals.length, 1);
  await workflow.generate();
  assert.equal(workflow.getSnapshot().finalized, null);
  await workflow.finalize();
  assert.deepEqual(names, ['Easter outreach', null]);
});

test('a custom name survives a rejected finalization', async () => {
  const { workflow } = setup(async () =>
    Response.json({ error: 'Generate proposals again' }, { status: 409 }),
  );
  workflow.setName('Easter outreach');
  await workflow.finalize();
  assert.equal(workflow.getSnapshot().customName, 'Easter outreach');
});

test('download feedback describes a browser request and gives the reconciliation step only for outgoing sheets', async () => {
  const { workflow } = setup(async () => pdfResponse());
  for (const target of ['newest', 'active', { batchId: batch.id }] as const) {
    await workflow.download(target);
    const { detail, headline } = workflow.getSnapshot().feedback ?? {};
    assert.equal(headline, 'Packet PDF sent to your browser');
    assert.doesNotMatch(detail ?? '', /downloaded/);
    assert.equal(
      detail?.includes('open Packets > Reconcile and compare the sheets that remain'),
      target !== 'newest',
    );
  }
});

test('downloads use the server filename only when it is a plain PDF name', async () => {
  const dispositions = [
    'attachment; filename="streetlight-batch.pdf"',
    'attachment; filename="../escape.pdf"',
    'attachment; filename="packets.pdf.exe"',
    null,
  ];
  const { workflow, filenames } = setup(async () => {
    const disposition = dispositions[filenames.length];
    return pdfResponse(disposition ? { 'content-disposition': disposition } : {});
  });
  for (const _ of dispositions) await workflow.download('newest');
  assert.deepEqual(filenames, [
    'streetlight-batch.pdf',
    'streetlight-packets.pdf',
    'streetlight-packets.pdf',
    'streetlight-packets.pdf',
  ]);
});

const proxyPage = (status: number) =>
  new Response('<html>Bad gateway</html>', { status, headers: { 'content-type': 'text/html' } });

test('failed generation gives a readable reason and describes what is actually preserved', async () => {
  const unreachable = 'Could not reach Streetlight. Check your connection and try again.';
  const failures: [() => Promise<Response>, string][] = [
    [() => Promise.reject(new TypeError('Failed to fetch')), unreachable],
    [async () => proxyPage(502), 'Could not generate packet proposals.'],
    [async () => proxyPage(200), 'Could not generate packet proposals.'],
    [
      async () => Response.json({ error: 'Complete Region Setup first.' }, { status: 403 }),
      'Complete Region Setup first.',
    ],
  ];
  for (const [fail, reason] of failures) {
    const { workflow } = setup(async (url) => {
      if (String(url) === '/api/packet-proposals') return fail();
      return String(url).endsWith('/finalize') ? Response.json(batch) : pdfResponse();
    });
    const detail = () => workflow.getSnapshot().feedback?.detail;
    await workflow.generate();
    assert.equal(detail(), `${reason} Your previous proposals are still ready to review.`);
    await workflow.finalize();
    await workflow.generate();
    assert.equal(detail(), `${reason} Your finalized batch is still saved.`);
    assert.equal(workflow.getSnapshot().finalized?.id, batch.id);
    workflow.updateRow(0, 'quantity', '2');
    await workflow.generate();
    assert.equal(detail(), `${reason} Your packet sizes are still here.`);
  }
});

test('a download that is not a PDF is never saved and stays retryable', async () => {
  const failures: [() => Promise<Response>, string][] = [
    [async () => proxyPage(200), 'Could not download the packet PDF.'],
    [async () => proxyPage(502), 'Could not download the packet PDF.'],
    [
      () => Promise.reject(new TypeError('Failed to fetch')),
      'Could not reach Streetlight. Check your connection and try again.',
    ],
  ];
  for (const [fail, reason] of failures) {
    const { workflow, saved } = setup(fail);
    await workflow.download('active');
    const { feedback } = workflow.getSnapshot();
    assert.equal(saved.length, 0);
    assert.equal(feedback?.tone, 'error');
    assert.equal(feedback?.detail, `${reason} The finalized batch is still saved.`);
    assert.equal(feedback?.retryTarget, 'active');
  }
});

test('a rejected finalization does not repeat the final period of the server message', async () => {
  const { workflow } = setup(async () =>
    Response.json(
      { error: 'Packet proposals changed. Generate proposals again.' },
      { status: 409 },
    ),
  );
  await workflow.finalize();
  assert.equal(
    workflow.getSnapshot().feedback?.detail,
    'Packet proposals changed. Generate proposals again. Your reviewed proposals are still here.',
  );
});

test('import warnings suggest extra tracts only when the reasons affect tract estimates', () => {
  const unnamed = '2 populated road groups still have no supported street name.';
  const mismatch =
    '3 road groups have materially different address and residential-building counts.';
  const unmatched = '4 residential building footprints could not be matched to a road.';
  const headline = (...reasons: string[]) => importWarningGuidance(reasons).headline;
  assert.equal(headline(unnamed, mismatch, unmatched), 'Some tract estimates may be low.');
  assert.equal(headline(unnamed, mismatch), 'Some tract estimates may be off.');
  assert.match(importWarningGuidance([mismatch]).action, /extra tracts/);
  assert.equal(headline(unnamed), 'Some map data may be incomplete.');
  assert.doesNotMatch(importWarningGuidance([unnamed]).action, /extra tracts/);
});

test('import warnings shorten to their numbers and keep unrecognized warnings as written', () => {
  const reasons = (...warnings: string[]) => importWarningGuidance(warnings).reasons;
  assert.equal(
    reasons(
      'Address matching is below the 95% reliability target (91.0% matched).',
      '5 residential building footprints could not be matched to a road.',
      '31 populated road groups still have no supported street name.',
      '218 road groups have materially different address and residential-building counts.',
    ),
    '91.0% of addresses matched (target 95%) · 5 buildings unmatched · 31 unnamed road groups · 218 road groups with differing home counts',
  );
  assert.equal(
    reasons(
      '1 residential building footprint could not be matched to a road.',
      '1 populated road group still has no supported street name.',
      '1 road group has materially different address and residential-building counts.',
    ),
    '1 building unmatched · 1 unnamed road group · 1 road group with differing home counts',
  );
  const unknown = 'A future importer warning.';
  assert.equal(
    reasons('2 populated road groups still have no supported street name.', unknown),
    `2 unnamed road groups · ${unknown}`,
  );
  assert.equal(importWarningGuidance([unknown]).headline, 'Some map data may be incomplete.');
});

test('missing address points make estimates unreliable and outrank other import warnings', () => {
  const guidance = importWarningGuidance([
    '4 residential building footprints could not be matched to a road.',
    'No usable address points were available for this territory.',
  ]);
  assert.equal(guidance.headline, 'Tract estimates are unreliable and may be low.');
  assert.doesNotMatch(guidance.action, /few extra tracts/);
  assert.equal(guidance.reasons, '4 buildings unmatched · No usable address points');
});

test('a smaller packet size is never offered as the fix for a missing starting address', () => {
  const cleanup = 'Some overdue streets need a smaller cleanup packet.';
  const missing = 'Skipped a connected area because no usable starting address was available.';
  const fewer = 'Generated fewer packets because no more sensible eligible streets were available.';
  assert.deepEqual(proposalWarningGuidance([cleanup, fewer], true), [
    `${cleanup} Adding a smaller packet size and generating again may reach them.`,
    fewer,
  ]);
  assert.deepEqual(proposalWarningGuidance([cleanup, fewer], false), [cleanup, fewer]);
  for (const canRegenerate of [true, false]) {
    assert.deepEqual(proposalWarningGuidance([missing, cleanup, fewer], canRegenerate), [
      missing,
      'A smaller packet size cannot fix a missing starting address, but it may reach other overdue streets.',
      fewer,
    ]);
  }
});
