/**
 * One query object on every target. The Node server and `vura dev` hand API
 * routes Celsian's parsed query; pages, middleware and the Vite plugin use
 * `queryFromUrl`; the generated function, Lambda and Cloudflare entries run
 * QUERY_FROM_URL_SOURCE. All three must agree, repeated keys included.
 */
import { describe, expect, it } from 'vitest';
import { Buffer } from 'node:buffer';
import { createApiApp } from '../src/runtime/api-app.js';
import { generateFunctionEntry } from '../src/build.js';
import { queryFromUrl, QUERY_FROM_URL_SOURCE } from '../src/match.js';

const generatedQueryFromUrl = new Function(`${QUERY_FROM_URL_SOURCE}\nreturn queryFromUrl;`)() as typeof queryFromUrl;

const QUERIES = [
  '',
  '?page=2',
  '?tag=a&tag=b&page=2',
  '?tag=a&tag=b&tag=c',
  '?empty=&flag',
  '?q=caf%C3%A9+au+lait&a%20b=1',
  '?__proto__=x&constructor=y&prototype=z&ok=1',
];

async function celsianQuery(search: string): Promise<unknown> {
  const app = createApiApp({ routes: [{
    urlPattern: '/api/echo', methods: ['GET'], kind: 'serverless', filePath: 'src/api/echo.ts', config: {},
    module: { GET: (req: { query: unknown }) => ({ query: req.query }) },
  }] });
  const response = await app.handle(new Request(`http://localhost/api/echo${search}`));
  return ((await response.json()) as { query: unknown }).query;
}

describe('query parity between the Node server, queryFromUrl and the generated entries', () => {
  for (const search of QUERIES) {
    it(`parses ${JSON.stringify(search)} the same way everywhere`, async () => {
      const url = new URL(`http://localhost/api/echo${search}`);
      const typed = { ...queryFromUrl(url) };
      expect(typed).toEqual(await celsianQuery(search));
      expect({ ...generatedQueryFromUrl(url) }).toEqual(typed);
    });
  }

  it('gives every value of a repeated key, in order, in an object with no prototype', () => {
    const query = queryFromUrl(new URL('http://localhost/?tag=a&tag=b&page=2'));
    expect({ ...query }).toEqual({ tag: ['a', 'b'], page: '2' });
    expect(Object.getPrototypeOf(query)).toBeNull();
  });
});

describe('query in the generated function entry', () => {
  it('hands the route every value of a repeated key', async () => {
    const dataUrl = (source: string) => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
    const routeSource = 'export function GET(req, reply) { reply.json({ query: req.query }); }';
    const source = generateFunctionEntry(
      { filePath: 'src/api/echo.ts', urlPattern: '/api/echo', methods: ['GET'], kind: 'serverless', config: {} },
      '/tmp',
      null,
    ).replace(/from '\.\/route\.js';/, `from '${dataUrl(routeSource)}';`);
    const fn = (await import(/* @vite-ignore */ dataUrl(source))).default;
    const res = await fn.fetch(new Request('http://x/api/echo?tag=a&tag=b&page=2'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ query: { tag: ['a', 'b'], page: '2' } });
  });
});
