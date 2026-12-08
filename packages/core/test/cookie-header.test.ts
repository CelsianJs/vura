import { describe, expect, it } from 'vitest';
import { parseCookieHeader, readCookieFromHeaders } from '../src/cookie-header.js';

// The one parser behind cookieSession, readSession, middleware ctx.cookies and
// the action CSRF check. signed-cookie.test.ts holds it to @celsian/core's
// parseCookies; these cases pin the shapes that matter for security directly.
describe('parseCookieHeader', () => {
  it('keeps everything after the first = in a value', () => {
    expect({ ...parseCookieHeader('t=a=b==; s=eyJ9.sig=') }).toEqual({ t: 'a=b==', s: 'eyJ9.sig=' });
  });

  it('never carries a prototype key onto the jar', () => {
    const jar = parseCookieHeader('__proto__=x; constructor=y; prototype=z; a=1');
    expect(Object.getPrototypeOf(jar)).toBe(null);
    expect(Object.keys(jar)).toEqual(['a']);
  });

  it('keeps the raw value of a malformed escape and decodes a good one', () => {
    expect({ ...parseCookieHeader('a=%ZZ; b=%20x%3D') }).toEqual({ a: '%ZZ', b: ' x=' });
  });

  it('trims, lets the first duplicate win (RFC 6265), and skips pairs with no name or no =', () => {
    expect({ ...parseCookieHeader(' a = 1 ; a=2; =x; flag; b=') }).toEqual({ a: '1', b: '' });
  });
});

describe('readCookieFromHeaders', () => {
  it('reads a Headers object and a plain record alike', () => {
    expect(readCookieFromHeaders(new Headers({ cookie: 'a=1' }))).toBe('a=1');
    expect(readCookieFromHeaders(new Headers())).toBe('');
    expect(readCookieFromHeaders({ cookie: 'a=1' })).toBe('a=1');
    expect(readCookieFromHeaders({})).toBe('');
    expect(readCookieFromHeaders(null)).toBe('');
  });

  it('joins a repeated cookie header, so no entry is lost', () => {
    const header = readCookieFromHeaders({ cookie: ['a=1', 'vura_session=s.sig'] });
    expect(header).toBe('a=1; vura_session=s.sig');
    expect(parseCookieHeader(header).vura_session).toBe('s.sig');
  });
});
