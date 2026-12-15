import assert from 'node:assert/strict';
import test from 'node:test';
import { packetDownloadProgress } from './packet-download-progress.ts';

test('packet download progress names the selected scope and states only a known count', () => {
  assert.deepEqual(packetDownloadProgress(null, null), { busy: false, message: null });
  assert.deepEqual(packetDownloadProgress('newest', null), {
    busy: true,
    headline: 'Preparing newest batch PDF',
    message: 'Preparing packet maps and PDF…',
  });
  assert.equal(
    packetDownloadProgress('newest', null, 'previous').headline,
    'Preparing previous batch PDF',
  );
  assert.deepEqual(packetDownloadProgress('active', 12), {
    busy: true,
    headline: 'Preparing active packet PDF',
    message: 'Preparing 12 packet maps and PDF…',
  });
  assert.deepEqual(packetDownloadProgress('batch', 5, 'previous'), {
    busy: true,
    headline: 'Preparing finalized batch PDF',
    message: 'Preparing 5 packet maps and PDF…',
  });
});
