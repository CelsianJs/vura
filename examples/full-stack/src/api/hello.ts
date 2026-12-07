/**
 * GET /api/hello — Serverless route
 * Runs on CF Workers or Lambda (stateless, auto-scaling)
 */
import type { VuraRequest, VuraReply } from '@celsian/vura-core';

export const route = { kind: 'serverless' as const };

export function GET(req: VuraRequest, reply: VuraReply) {
  return reply.json({
    message: 'Hello from ThenJS!',
    timestamp: new Date().toISOString(),
  });
}
