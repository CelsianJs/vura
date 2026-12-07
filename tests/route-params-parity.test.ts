/**
 * One `req.params` on every target. The Node server takes its params from
 * Celsian's router, so its answer is the reference. Core's generated function
 * entry and the Cloudflare Worker run ROUTE_PARAMS_SOURCE; Lambda takes API
 * Gateway's path parameters, so for it this checks the parameter names the SAM
 * template declares and that the handler passes them through.
 */
import { describe, expect, it } from 'vitest';
import { cloudflareWorker, functionEntry, lambdaFunctions, nodeServer, withProject, type TargetRequest } from './target-harness.js';

const ROUTE_SOURCE = 'export function GET(req) { return { params: req.params }; }\n';
const SOURCES = { 'files/[...path].ts': ROUTE_SOURCE, 'v1/[id]/[...rest].ts': ROUTE_SOURCE, 'u/[name].ts': ROUTE_SOURCE };

/** Every one is a match on the Node server. */
const CASES: TargetRequest[] = [
  { file: 'files/[...path].ts', path: '/api/files/a' },
  { file: 'files/[...path].ts', path: '/api/files/a/b' },
  { file: 'files/[...path].ts', path: '/api/files/hello%20world/a%2Fb' },
  { file: 'files/[...path].ts', path: '/api/files/caf%C3%A9/x' },
  { file: 'v1/[id]/[...rest].ts', path: '/api/v1/7/x/y' },
  { file: 'v1/[id]/[...rest].ts', path: '/api/v1/a%2Fb/x' },
  { file: 'u/[name].ts', path: '/api/u/a%2Fb' },
];

/** A malformed escape inside a matched segment. */
const MALFORMED: TargetRequest = { file: 'files/[...path].ts', path: '/api/files/a/%ZZ' };

describe('req.params parity across the Node server, function entry, Lambda and Cloudflare', () => {
  it('gives every target the Node server params for named, nested and single-segment routes', async () => {
    await withProject(SOURCES, async (project) => {
      expect(project.manifest.api.map(route => route.urlPattern).sort()).toEqual(['/api/files/*path', '/api/u/:name', '/api/v1/:id/*rest']);
      const reference = await nodeServer(project, CASES);
      expect(reference.map(answer => answer.body)).toEqual([
        { params: { path: 'a' } },
        { params: { path: 'a/b' } },
        { params: { path: 'hello world/a/b' } },
        { params: { path: 'café/x' } },
        { params: { id: '7', rest: 'x/y' } },
        { params: { id: 'a/b', rest: 'x' } },
        { params: { name: 'a/b' } },
      ]);
      expect(await functionEntry(project, CASES)).toEqual(reference);
      expect(await cloudflareWorker(project, CASES)).toEqual(reference);
      expect(await lambdaFunctions(project, CASES)).toEqual(reference);
    });
  }, 60_000);

  it('answers a malformed escape in a matched segment with the Node server 400 on the function entry and Cloudflare', async () => {
    await withProject(SOURCES, async (project) => {
      const [reference] = await nodeServer(project, [MALFORMED]);
      expect(reference).toEqual({ status: 400, body: { error: 'Malformed URI in path', statusCode: 400, code: 'MALFORMED_URI' } });
      expect(await functionEntry(project, [MALFORMED])).toEqual([reference]);
      expect(await cloudflareWorker(project, [MALFORMED])).toEqual([reference]);
    });
  }, 60_000);
});
