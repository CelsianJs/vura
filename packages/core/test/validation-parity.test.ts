/**
 * One validation error shape on every target. The Node server and `vura dev`
 * validate an API route's `schema` through Celsian (createApiApp); the
 * generated function entry and the Lambda and Cloudflare handlers run
 * VALIDATE_REQUEST_SOURCE. The same invalid request must get the same 400
 * body from both, or a client written against one target breaks on another.
 */
import { describe, expect, it } from 'vitest';
import { createApiApp } from '../src/runtime/api-app.js';
import { VALIDATE_REQUEST_SOURCE } from '../src/validation.js';

interface Issue { path?: Array<string | number>; message: string }
type SafeParse = { success: true; data: unknown } | { success: false; error?: { issues: Issue[] } };

/** A Zod-shaped schema (parse and safeParse), which Celsian detects as Zod. */
function schema(check: (data: unknown) => Issue[] | null, options: { noErrorObject?: boolean } = {}) {
  const safeParse = (data: unknown): SafeParse => {
    const issues = check(data);
    if (!issues) return { success: true, data };
    return options.noErrorObject ? { success: false } : { success: false, error: { issues } };
  };
  return {
    safeParse,
    parse: (data: unknown) => {
      const result = safeParse(data);
      if (!result.success) throw new Error('invalid');
      return result.data;
    },
  };
}

const body = schema((data) => {
  const value = data as { name?: unknown; items?: Array<{ qty?: unknown }> } | undefined;
  const issues: Issue[] = [];
  if (typeof value?.name !== 'string' || value.name === '') issues.push({ path: ['name'], message: 'Required' });
  if (typeof value?.items?.[0]?.qty !== 'number') issues.push({ path: ['items', 0, 'qty'], message: 'Expected number' });
  return issues.length ? issues : null;
});
const query = schema((data) => (/^\d+$/.test(String((data as { page?: unknown }).page))
  ? null
  : [{ path: ['page'], message: 'Expected a page number' }]));
const params = schema((data) => (/^\d+$/.test((data as { id: string }).id)
  ? null
  : [{ path: ['id'], message: 'Expected a numeric id' }]));

type GeneratedValidate = (req: Record<string, unknown>, routeSchema: object) => { statusCode: number; body: unknown } | null;
const generatedValidate = new Function(`${VALIDATE_REQUEST_SOURCE}\nreturn validateRequest;`)() as GeneratedValidate;

const VALID_BODY = { name: 'tea', items: [{ qty: 2 }] };

/** Send one request through Celsian and through the generated validator. */
async function both(routeSchema: object, request: { id: string; page: string; body: unknown }) {
  const app = createApiApp({ routes: [{
    urlPattern: '/api/orders/:id', methods: ['POST'], kind: 'serverless', filePath: 'src/api/orders/[id].ts', config: {},
    module: { schema: routeSchema, POST: () => ({ ok: true }) },
  }] });
  const response = await app.handle(new Request(`http://localhost/api/orders/${request.id}?page=${request.page}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request.body),
  }));
  const generated = generatedValidate(
    { parsedBody: request.body, query: { page: request.page }, params: { id: request.id } },
    routeSchema,
  );
  return { node: { status: response.status, body: await response.json() }, generated };
}

describe('validation error parity between the Node server and the generated entries', () => {
  it('answers an invalid body with the same 400 body, nested paths included', async () => {
    const { node, generated } = await both({ body }, { id: '1', page: '1', body: { name: '', items: [{}] } });
    expect(node).toEqual({
      status: 400,
      body: {
        error: 'Validation failed',
        message: 'Validation failed: • name: Required • items.0.qty: Expected number',
        statusCode: 400,
        code: 'VALIDATION_FAILED',
        issues: [
          { path: ['name'], message: 'Required' },
          { path: ['items', 0, 'qty'], message: 'Expected number' },
        ],
      },
    });
    expect(generated).toEqual({ statusCode: 400, body: node.body });
  });

  it('reports only the first failing target, body before query before params', async () => {
    const all = { body, query, params };
    const bodyFirst = await both(all, { id: 'x', page: 'x', body: {} });
    expect(bodyFirst.generated).toEqual({ statusCode: 400, body: bodyFirst.node.body });
    expect(bodyFirst.node.body.issues.map((issue: Issue) => issue.path![0])).toEqual(['name', 'items']);

    const queryNext = await both(all, { id: 'x', page: 'x', body: VALID_BODY });
    expect(queryNext.generated).toEqual({ statusCode: 400, body: queryNext.node.body });
    expect(queryNext.node.body.issues).toEqual([{ path: ['page'], message: 'Expected a page number' }]);

    const paramsLast = await both(all, { id: 'x', page: '2', body: VALID_BODY });
    expect(paramsLast.generated).toEqual({ statusCode: 400, body: paramsLast.node.body });
    expect(paramsLast.node.body.issues).toEqual([{ path: ['id'], message: 'Expected a numeric id' }]);
  });

  it('answers a schema that fails without an error object the same way', async () => {
    const broken = schema(() => [], { noErrorObject: true });
    const { node, generated } = await both({ body: broken }, { id: '1', page: '1', body: {} });
    expect(node.status).toBe(400);
    expect(node.body.issues).toEqual([{ message: 'Zod schema reported a failed parse without an error object.' }]);
    expect(generated).toEqual({ statusCode: 400, body: node.body });
  });

  it('lets a valid request through on both', async () => {
    const { node, generated } = await both({ body, query, params }, { id: '7', page: '2', body: VALID_BODY });
    expect(node).toEqual({ status: 200, body: { ok: true } });
    expect(generated).toBeNull();
  });
});
