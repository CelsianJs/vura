import type { VuraRequest } from '@celsian/vura-core';
import { handleProbe } from '../lib/probe-contract.js';

export const route = { kind: 'serverless' as const };

export function GET(req: VuraRequest): Response {
  return handleProbe(req, 'function');
}
