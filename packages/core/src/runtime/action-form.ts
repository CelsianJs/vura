/** Native HTML forms share the action endpoint, never the JSON call surface. */
import type { CelsianReply } from '@celsian/core';
import { parseCookieHeader } from '../cookie-header.js';
import { isHttpError } from '../errors.js';
import {
  actionId, csrfCookieName, csrfSetCookie, CSRF_TOKEN, issueCsrfToken, isSameOrigin, timingSafeEqual,
} from './actions.js';

export type FormActionHandler = (
  fields: FormData,
  request: Pick<Request, 'method' | 'url' | 'headers'>,
) => unknown;

const FORM_ACTION = Symbol.for('vura.action.form');
interface FormAction {
  readonly [FORM_ACTION]: true;
  readonly redirectTo: string;
  readonly handler: FormActionHandler;
}

/** Only a server-chosen, root-relative path may become a Location header. */
function localPath(path: string): string {
  if (typeof path === 'string' && path.startsWith('/') && !path.startsWith('//') &&
      !/[\\\x00-\x1f\x7f]/.test(path)) {
    const url = new URL(path, 'https://local.invalid');
    // Dot segments can turn an apparently local path into //host after
    // normalization. Do not hand an intermediary encoded separators either.
    if (!url.pathname.startsWith('//') && !/%(?:2f|5c|0a|0d)/i.test(url.pathname)) {
      return url.pathname + url.search + url.hash;
    }
  }
  throw new TypeError('[vura] A form action redirectTo must be a local path starting with a single /.');
}

/**
 * A deliberately non-callable export: registerActionModules skips it, even
 * when a client sends a JSON request with a valid action id and CSRF token.
 */
export function defineFormAction(options: { redirectTo: string }, handler: FormActionHandler): FormAction {
  return Object.freeze({ [FORM_ACTION]: true as const, redirectTo: localPath(options.redirectTo), handler });
}

/** Keep this app's live exports separate from other apps and old dev generations. */
export function collectFormActions(modules: Record<string, Record<string, unknown>> = {}): Map<string, FormAction> {
  const forms = new Map<string, FormAction>();
  for (const [moduleId, mod] of Object.entries(modules)) {
    if (!mod) continue;
    for (const [name, value] of Object.entries(mod)) {
      if (name === 'default' || !value || typeof value !== 'object' || (value as FormAction)[FORM_ACTION] !== true) continue;
      forms.set(actionId(moduleId, name), value as FormAction);
    }
  }
  return forms;
}

// Layout, page and renderer may each inline this module. Share state only for
// the lifetime of their common request, never between visitors or renders.
const FORM_TOKENS = Symbol.for('vura.action.form-tokens');
type FormToken = { token: string; setCookie?: string };
const shared = globalThis as typeof globalThis & { [FORM_TOKENS]?: WeakMap<Request, FormToken> };

function formOrigin(request: Request): URL {
  const url = new URL(request.url);
  if (request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() === 'https') url.protocol = 'https:';
  return url;
}

/**
 * Call in a server loader. A separate cookie lets the JS stub refresh its
 * JSON token without breaking forms already open in this or another tab.
 */
export function actionFormToken(request: Request | undefined): string {
  if (!request) throw new Error('[vura] actionFormToken requires a server page request.');
  const tokens = shared[FORM_TOKENS] ??= new WeakMap<Request, FormToken>();
  const current = tokens.get(request);
  if (current) return current.token;
  const secure = formOrigin(request).protocol === 'https:';
  const cookie = parseCookieHeader(request.headers.get('cookie'))[csrfCookieName(secure, 'form')];
  const token = cookie && CSRF_TOKEN.test(cookie) ? cookie : issueCsrfToken();
  tokens.set(request, token === cookie ? { token } : { token, setCookie: csrfSetCookie(token, secure, 'form') });
  return token;
}

/** @internal Used by both the streaming and buffered page renderer. */
export function actionFormHeaders(request: Request): Record<string, string> {
  const state = shared[FORM_TOKENS]?.get(request);
  if (!state) return {};
  return { 'cache-control': 'private, no-store', ...(state.setCookie ? { 'set-cookie': state.setCookie } : {}) };
}

/** Mixed JSON/form transports must still fail the JSON content-type gate. */
export function isActionForm(request: Request): boolean {
  const type = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  return request.method === 'POST' && !request.headers.has('x-vura-action') && !request.headers.has('x-vura-csrf') &&
    (type === 'application/x-www-form-urlencoded' || type === 'multipart/form-data');
}

/** Called inside the existing global hook lifecycle, after the host's body limit. */
export async function handleActionForm(
  request: Request & { parsedBody: unknown },
  reply: Pick<CelsianReply, 'status' | 'header' | 'send'>,
  forms: ReadonlyMap<string, FormAction>,
): Promise<Response> {
  reply.header('cache-control', 'no-store').header('content-type', 'text/plain; charset=utf-8');
  const fail = (status: number, message: string) => reply.status(status).send(message);
  const { method, url, headers } = request;
  const target = formOrigin(request);
  if (!isSameOrigin({ method, url: target.href, headers: Object.fromEntries(headers) }) ||
      (headers.has('origin') && headers.get('origin') !== target.origin)) {
    return fail(403, 'Cross-origin action request rejected');
  }
  const fields = request.parsedBody;
  if (!(fields instanceof FormData)) return fail(400, 'Invalid form body');
  const csrf = fields.getAll('_csrf');
  const cookie = parseCookieHeader(headers.get('cookie'))[csrfCookieName(target.protocol === 'https:', 'form')];
  if (!cookie || !CSRF_TOKEN.test(cookie) || csrf.length !== 1 ||
      typeof csrf[0] !== 'string' || !timingSafeEqual(csrf[0], cookie)) {
    return fail(403, 'Invalid or missing CSRF token');
  }
  const ids = fields.getAll('_action');
  if (ids.length !== 1 || typeof ids[0] !== 'string' || !ids[0]) return fail(400, 'Expected one action id');
  const form = forms.get(ids[0]);
  if (!form) return fail(404, 'Action not found');
  fields.delete('_action');
  fields.delete('_csrf');
  try {
    await form.handler(fields, { method, url, headers });
  } catch (error) {
    if (isHttpError(error) && error.statusCode >= 400 && error.statusCode < 500) {
      return fail(error.statusCode, error.message);
    }
    console.error(`[vura] form action "${ids[0]}" failed:`, error);
    return fail(500, 'Internal Server Error');
  }
  return reply.header('location', form.redirectTo).status(303).send('');
}
