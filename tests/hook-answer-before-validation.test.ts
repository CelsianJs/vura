/**
 * An onRequest hook that answers ends the request on every target. On the Node
 * server a hook's reply is the response and the route's schema is never
 * checked, so an unauthenticated caller gets the hook's 401 and learns nothing
 * about the schema from a validation 400. Every other target must match.
 */
import { describe, expect, it } from 'vitest';
import { cloudflareWorker, functionEntry, lambdaFunctions, nodeServer, withProject, type TargetRequest } from './target-harness.js';

const HOOKS_SOURCE = `export const onRequest = [(req, reply) => {
  if (req.headers.get('authorization') !== 'Bearer ok') return reply.status(401).json({ error: 'Unauthorized' });
}];
`;

/** A Zod-shaped schema (parse and safeParse) that wants a numeric \`n\`, in the body or the query. */
const ROUTE_SOURCE = `const numeric = {
  safeParse(data) {
    return data && /^\\d+$/.test(String(data.n))
      ? { success: true, data }
      : { success: false, error: { issues: [{ path: ['n'], message: 'Expected a number' }] } };
  },
  parse(data) { const result = this.safeParse(data); if (!result.success) throw new Error('invalid'); return result.data; },
};
export const schema = { body: numeric, query: numeric };
export function POST() { return { ok: true }; }
`;

const json = { 'content-type': 'application/json' };
const authorized = { ...json, authorization: 'Bearer ok' };

const REQUESTS: TargetRequest[] = [
  // No credentials and an invalid body and query: the hook's 401, not the schema's 400.
  { file: 'orders.ts', path: '/api/orders?n=x', method: 'POST', headers: json, body: '{"n":"x"}' },
  // No credentials and a valid body but an invalid query.
  { file: 'orders.ts', path: '/api/orders?n=x', method: 'POST', headers: json, body: '{"n":1}' },
  // Credentials: the schema is checked.
  { file: 'orders.ts', path: '/api/orders?n=x', method: 'POST', headers: authorized, body: '{"n":"x"}' },
  { file: 'orders.ts', path: '/api/orders?n=1', method: 'POST', headers: authorized, body: '{"n":1}' },
];

describe('an onRequest hook that answers ends the request before validation', () => {
  it('gives the hook 401 on every target, and checks the schema only once the hook lets the request through', async () => {
    await withProject({ '_hooks.ts': HOOKS_SOURCE, 'orders.ts': ROUTE_SOURCE }, async (project) => {
      const reference = await nodeServer(project, REQUESTS);
      expect(reference.map(answer => answer.status)).toEqual([401, 401, 400, 200]);
      expect(reference[0].body).toEqual({ error: 'Unauthorized' });
      expect(await functionEntry(project, REQUESTS)).toEqual(reference);
      expect(await lambdaFunctions(project, REQUESTS)).toEqual(reference);
      expect(await cloudflareWorker(project, REQUESTS)).toEqual(reference);
    });
  }, 60_000);
});
