import { authenticatedRoute } from '../../../lib/authenticated-route.ts';
import { withProposalFingerprint } from '../../../lib/packet-finalization.ts';
import { getPacketGenerationWorkspace } from '../../../lib/packet-persistence.ts';
import {
  generatePacketProposals,
  type PacketSizeRequest,
  parsePacketSizeRequests,
} from '../../../lib/packet-selection.ts';
import { applyMvpCapabilities } from '../../../lib/product-capabilities.ts';
import { logRouteFailure } from '../../../lib/route-diagnostics.ts';

export async function proposePackets(request: Request): Promise<Response> {
  let requests: PacketSizeRequest[];
  try {
    const body: unknown = await request.json();
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).length !== 1 ||
      !Object.hasOwn(body, 'requests')
    ) {
      throw new Error('Invalid packet request');
    }
    requests = parsePacketSizeRequests((body as { requests: unknown }).requests);
  } catch {
    return Response.json({ error: 'Invalid packet request' }, { status: 400 });
  }

  try {
    const workspace = applyMvpCapabilities(getPacketGenerationWorkspace());
    return Response.json(
      withProposalFingerprint(generatePacketProposals({ ...workspace, requests })),
    );
  } catch (error) {
    logRouteFailure('packet_proposals', error);
    return Response.json({ error: 'Could not generate packet proposals' }, { status: 500 });
  }
}

export const POST = authenticatedRoute(
  proposePackets,
  undefined,
  undefined,
  false,
  'packet_proposals',
);
