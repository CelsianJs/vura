/**
 * Default response security headers, shared by every Vura server: the Node
 * server, `vura dev`, the generated function entries and the adapters.
 *
 * A header the app sets itself (a route, middleware, a hook or a page) always
 * wins over a default. vura.config `security.headers` changes or removes
 * single defaults, adds others, or (`false`) turns them all off.
 */

export const DEFAULT_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'SAMEORIGIN',
});

/**
 * vura.config `security.headers`: `false` turns every default off; an object
 * sets a header's value (a string) or removes a default (`false`). Names are
 * case-insensitive.
 */
export type SecurityHeadersConfig = boolean | Record<string, string | false>;

export interface SecurityConfig {
  headers?: SecurityHeadersConfig;
}

/** Lowercased `[name, value]` pairs, ready to apply to a response. */
export type SecurityHeaderList = ReadonlyArray<readonly [string, string]>;

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function describe(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

/**
 * Check vura.config `security`. Returns it unchanged, or undefined when unset;
 * throws naming `name` (and the offending header) otherwise.
 */
export function checkSecurityConfig(value: unknown, name: string): SecurityConfig | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`[vura] ${name} must be an object such as { headers: false }; got ${describe(value)}.`);
  }
  const headers = (value as SecurityConfig).headers;
  if (headers === undefined || typeof headers === 'boolean') return value as SecurityConfig;
  if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) {
    throw new Error(
      `[vura] ${name}.headers must be false (no default headers) or an object of header names to a string value or false; got ${describe(headers)}.`,
    );
  }
  for (const [header, headerValue] of Object.entries(headers)) {
    if (!HEADER_NAME.test(header)) {
      throw new Error(`[vura] ${name}.headers has an invalid header name ${JSON.stringify(header)}.`);
    }
    if (headerValue === false) continue;
    if (typeof headerValue !== 'string' || headerValue.trim() === '' || /[\r\n\0]/.test(headerValue)) {
      throw new Error(
        `[vura] ${name}.headers[${JSON.stringify(header)}] must be a non-empty single-line string, or false to remove it; got ${describe(headerValue)}.`,
      );
    }
  }
  return value as SecurityConfig;
}

/** The headers every response gets under `config`, defaults merged with overrides. */
export function resolveSecurityHeaders(config?: SecurityConfig): Array<[string, string]> {
  const headers = config?.headers;
  if (headers === false) return [];
  const merged = new Map<string, string | false>(Object.entries(DEFAULT_SECURITY_HEADERS));
  if (headers && typeof headers === 'object') {
    for (const [name, value] of Object.entries(headers)) merged.set(name.toLowerCase(), value);
  }
  const list: Array<[string, string]> = [];
  for (const [name, value] of merged) if (value !== false) list.push([name, value]);
  return list;
}

/**
 * Set each header on a Node response that does not already carry it. Call it
 * before anything else writes: headers passed to `writeHead` later, or set by
 * the app, replace these.
 */
export function setSecurityHeaders(
  res: { hasHeader(name: string): boolean; setHeader(name: string, value: string): unknown },
  list: SecurityHeaderList,
): void {
  for (const [name, value] of list) if (!res.hasHeader(name)) res.setHeader(name, value);
}

/** Whether `name` is one of the security headers in `list` (case-insensitive). */
export function isSecurityHeader(list: SecurityHeaderList, name: string): boolean {
  const lower = name.toLowerCase();
  return list.some(([header]) => header === lower);
}

/**
 * `response` with each header in `list` it does not already carry. Returns
 * the same Response when nothing is missing; one whose headers are immutable
 * (`Response.redirect()`, a `fetch()` result) is copied first.
 */
export function withSecurityHeaders(response: Response, list: SecurityHeaderList): Response {
  const missing = list.filter(([name]) => !response.headers.has(name));
  if (missing.length === 0) return response;
  try {
    for (const [name, value] of missing) response.headers.set(name, value);
    return response;
  } catch {
    // Immutable headers: copy the response, then set them on the copy.
    const copy = new Response(response.body, response);
    for (const [name, value] of missing) copy.headers.set(name, value);
    return copy;
  }
}

/**
 * JavaScript source for generated entries that cannot import core (the
 * serverless function entry, the Lambda and Cloudflare handlers): the
 * resolved list as `SECURITY_HEADERS`, plus `withSecurityHeaders(response)`
 * for a Web Response and `withSecurityHeaderRecord(headers)` for a plain
 * header object. Same rules as the exported helpers above.
 */
export function securityHeadersSource(list: SecurityHeaderList): string {
  return `const SECURITY_HEADERS = ${JSON.stringify(list)};
function withSecurityHeaders(response) {
  const missing = SECURITY_HEADERS.filter(([name]) => !response.headers.has(name));
  if (missing.length === 0) return response;
  try {
    for (const [name, value] of missing) response.headers.set(name, value);
    return response;
  } catch {
    const copy = new Response(response.body, response);
    for (const [name, value] of missing) copy.headers.set(name, value);
    return copy;
  }
}
function withSecurityHeaderRecord(headers) {
  const out = { ...(headers || {}) };
  const present = new Set(Object.keys(out).map((name) => name.toLowerCase()));
  for (const [name, value] of SECURITY_HEADERS) if (!present.has(name)) out[name] = value;
  return out;
}`;
}
