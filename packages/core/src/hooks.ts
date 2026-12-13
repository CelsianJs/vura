/**
 * Vura Lifecycle Hooks: global and route-level onRequest, onError, onResponse.
 */

import type { VuraRequest, VuraReply } from './handler.js';
import type { Logger } from './logger.js';
import { isHttpError } from './errors.js';
import { beginAfter, finishAfter } from './after.js';

// ─── Types ───

/**
 * Request hook — runs before the route handler.
 * Can modify the request, short-circuit with a reply, or throw to trigger onError.
 * Returning a non-undefined value short-circuits the handler.
 */
export type OnRequestHook = (
  req: VuraRequest,
  reply: VuraReply,
) => void | Promise<void>;

/**
 * Error hook — runs when the handler or a prior hook throws.
 * Can transform the error, modify the response, or rethrow.
 * If it doesn't throw, the error is considered "handled" and the
 * returned value (if any) becomes the response.
 */
export type OnErrorHook = (
  error: Error,
  req: VuraRequest,
  reply: VuraReply,
) => void | unknown | Promise<void | unknown>;

/**
 * Response hook — runs after the response has been sent.
 * Used for logging, metrics, cleanup. Cannot modify the response.
 * Errors in response hooks are logged but do not affect the client.
 */
export type OnResponseHook = (
  req: VuraRequest,
  reply: VuraReply,
  responseInfo: ResponseInfo,
) => void | Promise<void>;

/**
 * Information about the completed response, passed to onResponse hooks.
 */
export interface ResponseInfo {
  /** HTTP status code that was sent */
  statusCode: number;
  /** Response duration in milliseconds */
  durationMs: number;
  /** Whether an error occurred during handling */
  hadError: boolean;
}

/**
 * Route-level hook configuration.
 * Attach to a route's config to add hooks specific to that route.
 */
export interface RouteHooks {
  onRequest?: OnRequestHook[];
  onError?: OnErrorHook[];
  onResponse?: OnResponseHook[];
}

// ─── Hook Registry ───

/**
 * Central hook manager. Maintains ordered lists of global hooks
 * and provides the execution pipeline.
 */
export class HookRegistry {
  private requestHooks: OnRequestHook[] = [];
  private errorHooks: OnErrorHook[] = [];
  private responseHooks: OnResponseHook[] = [];
  private logger: Logger | null = null;

  /**
   * Attach a logger for hook error reporting.
   */
  setLogger(logger: Logger): void {
    this.logger = logger;
  }

  /**
   * Register a global onRequest hook.
   * Runs before route matching on every request.
   */
  onRequest(fn: OnRequestHook): void {
    this.requestHooks.push(fn);
  }

  /**
   * Register a global onError hook.
   * Runs when any handler or hook throws an error.
   */
  onError(fn: OnErrorHook): void {
    this.errorHooks.push(fn);
  }

  /**
   * Register a global onResponse hook.
   * Runs after the response is sent on every request.
   */
  onResponse(fn: OnResponseHook): void {
    this.responseHooks.push(fn);
  }

  /**
   * Execute all onRequest hooks (global + route-level) in order.
   * If any hook throws, execution stops and the error propagates.
   */
  async runOnRequest(
    req: VuraRequest,
    reply: VuraReply,
    routeHooks?: OnRequestHook[],
  ): Promise<void> {
    // Global hooks first
    for (const hook of this.requestHooks) {
      await hook(req, reply);
    }
    // Route-level hooks
    if (routeHooks) {
      for (const hook of routeHooks) {
        await hook(req, reply);
      }
    }
  }

  /**
   * Execute all onError hooks (global + route-level) in order.
   * Returns the result of the last hook that returns a value,
   * or re-throws if no hook handles the error.
   */
  async runOnError(
    error: Error,
    req: VuraRequest,
    reply: VuraReply,
    routeHooks?: OnErrorHook[],
  ): Promise<{ handled: boolean; result?: unknown }> {
    const allHooks = [...this.errorHooks, ...(routeHooks ?? [])];

    if (allHooks.length === 0) {
      return { handled: false };
    }

    let lastResult: unknown;
    let handled = false;

    for (const hook of allHooks) {
      try {
        const result = await hook(error, req, reply);
        if (result !== undefined) {
          lastResult = result;
          handled = true;
        } else {
          handled = true;
        }
      } catch (hookError) {
        // Error hook itself threw — this is the new error
        // Continue to next hook with the new error
        error = hookError instanceof Error ? hookError : new Error(String(hookError));
      }
    }

    return { handled, result: lastResult };
  }

  /**
   * Execute all onResponse hooks (global + route-level) in order.
   * Errors in response hooks are caught and logged — they never
   * affect the response that was already sent.
   */
  async runOnResponse(
    req: VuraRequest,
    reply: VuraReply,
    info: ResponseInfo,
    routeHooks?: OnResponseHook[],
  ): Promise<void> {
    const allHooks = [...this.responseHooks, ...(routeHooks ?? [])];

    for (const hook of allHooks) {
      try {
        await hook(req, reply, info);
      } catch (err) {
        // Log but don't throw — response is already sent
        if (this.logger) {
          this.logger.error('onResponse hook error', {
            error: err instanceof Error ? err.message : String(err),
            hook: hook.name || '<anonymous>',
          });
        }
      }
    }
  }

  /**
   * Get counts for diagnostics / testing.
   */
  getStats(): { request: number; error: number; response: number } {
    return {
      request: this.requestHooks.length,
      error: this.errorHooks.length,
      response: this.responseHooks.length,
    };
  }

  /**
   * Remove all registered hooks (useful for testing).
   */
  clear(): void {
    this.requestHooks = [];
    this.errorHooks = [];
    this.responseHooks = [];
  }
}

// ─── Default Instance ───

let _defaultRegistry: HookRegistry | null = null;

/**
 * Get the default hook registry.
 */
export function getHookRegistry(): HookRegistry {
  if (!_defaultRegistry) {
    _defaultRegistry = new HookRegistry();
  }
  return _defaultRegistry;
}

/**
 * Create a new hook registry.
 */
export function createHookRegistry(): HookRegistry {
  return new HookRegistry();
}

/**
 * Replace the default hook registry (useful for testing).
 */
export function setDefaultHookRegistry(registry: HookRegistry): void {
  _defaultRegistry = registry;
}

// ─── Convenience: Execute Full Lifecycle ───

/**
 * Execute the full request lifecycle with hooks.
 * This is the main integration point used by the dev server and generated server entries.
 *
 * Flow:
 *   1. Run onRequest hooks (global + route)
 *   2. Run the handler
 *   3. Run onResponse hooks (global + route)
 *
 * On error at any step:
 *   - Run onError hooks
 *   - If handled, use the hook's response
 *   - If not handled, return 500
 *   - Always run onResponse hooks (with hadError: true)
 */
export async function executeWithHooks(
  registry: HookRegistry,
  req: VuraRequest,
  reply: VuraReply,
  handler: () => unknown | Promise<unknown>,
  routeHooks?: RouteHooks,
): Promise<{ statusCode: number; hadError: boolean; result?: unknown }> {
  const startTime = performance.now();
  let statusCode = 200;
  let hadError = false;
  let handlerResult: unknown;

  beginAfter(req);
  try {
    // 1. onRequest hooks
    await registry.runOnRequest(req, reply, routeHooks?.onRequest);

    // 2. Handler
    handlerResult = await handler();
  } catch (err) {
    hadError = true;
    const error = err instanceof Error ? err : new Error(String(err));

    // Extract status code from HttpError, default to 500.
    // Branded check, not instanceof: a programmatic server bundles its route
    // modules separately, so an HttpError thrown by a route is a different
    // class object from the one this module closes over and instanceof
    // flattened every deliberate status into a 500.
    statusCode = isHttpError(error) ? error.statusCode : 500;

    // 3. onError hooks
    const errorResult = await registry.runOnError(
      error,
      req,
      reply,
      routeHooks?.onError,
    );

    if (!errorResult.handled) {
      // statusCode already set from error above
    }
  } finally {
    // 4. onResponse hooks (always run)
    const durationMs = Math.round((performance.now() - startTime) * 100) / 100;
    try {
      await registry.runOnResponse(
        req,
        reply,
        { statusCode, durationMs, hadError },
        routeHooks?.onResponse,
      );
    } finally {
      await finishAfter(req);
    }
  }

  return { statusCode, hadError, result: handlerResult };
}

/**
 * Hook plumbing for the generated API entries that cannot import core
 * (`dist/functions/`, the Lambda and Cloudflare handlers), so all three run
 * the same hooks in the same order. Global hooks come first in every phase,
 * so an app-wide auth or audit hook sees a request before any route's own. A
 * throwing onError hook hands its error to the next. A throwing onResponse
 * hook is reported the way HookRegistry does and the rest still run: the
 * response is already decided, but the failure must not be silent.
 */
export const HOOK_HELPERS_SOURCE: string = `function normalizeHooks(hooks) {
  const list = (value) => value ? (Array.isArray(value) ? value : [value]) : [];
  return { onRequest: list(hooks.onRequest), onError: list(hooks.onError), onResponse: list(hooks.onResponse) };
}

function mergeHooks(globalHooks, routeHooks) {
  const merged = (name) => [...globalHooks[name], ...routeHooks[name]];
  return { onRequest: merged('onRequest'), onError: merged('onError'), onResponse: merged('onResponse') };
}

async function runHooks(hooks, ...args) {
  for (const hook of hooks) {
    const response = await hook(...args);
    if (response instanceof Response) return response;
    if (args[1].sent) break;
  }
}

async function runOnError(error, req, reply, hooks) {
  let handled = false;
  for (const hook of hooks) {
    try { await hook(error, req, reply); handled = true; }
    catch (hookError) { error = hookError; }
  }
  return { handled, error };
}

async function runOnResponse(hooks, ...args) {
  for (const hook of hooks) {
    try { await hook(...args); }
    catch (error) { console.error('[vura] onResponse hook error', { error: error instanceof Error ? error.message : String(error), hook: hook.name || '<anonymous>' }); }
  }
}`;

/**
 * `req.headers` for the Lambda and Cloudflare entries, which build it as a
 * plain lowercased object while the hot server and `dist/functions/` hand
 * hooks a `Headers`. Non-enumerable `.get`/`.has` let one hooks file
 * (`req.headers.get('authorization')`) run on every target and leave
 * `Object.keys`, spread, `JSON.stringify` and `req.headers['x-thing']` as they
 * were.
 */
export const HEADER_ACCESSORS_SOURCE: string = `function withHeaderAccessors(headers) {
  const read = (name) => {
    const value = headers[String(name).toLowerCase()];
    return value === undefined ? null : value;
  };
  Object.defineProperties(headers, {
    get: { value: read, writable: true, configurable: true, enumerable: false },
    has: { value: (name) => read(name) !== null, writable: true, configurable: true, enumerable: false },
  });
  return headers;
}`;

/**
 * One API request through the generated entries, in the Node server's order:
 * onRequest hooks, then schema validation, then the handler, with onError and
 * onResponse around them. A hook that answers (reply.json/send/redirect) ends
 * the request, so a denied caller gets the hook's 401, never the schema's 400.
 * `rejection` is an answer the Node server gives from its router before any
 * hook (a malformed escape in the path); onResponse still sees it. Needs
 * HOOK_HELPERS_SOURCE and VALIDATE_REQUEST_SOURCE. Each entry turns the
 * outcome into its own response type.
 */
export const RUN_API_REQUEST_SOURCE: string = `async function runApiRequest(req, handlerFn, lifecycleHooks, routeSchema, rejection) {
  let statusCode = 200;
  let body = null;
  let sent = false;
  const responseHeaders = { 'content-type': 'application/json' };
  let explicitContentType = false;
  // reply.headers is the header record itself, and the entry builds its
  // response from reply.headers, so a hook that replaces the property (such as
  // cookieSession's Proxy) is read rather than ignored.
  const reply = {
    headers: responseHeaders,
    status(code) { statusCode = code; return reply; },
    header(name, value) {
      if (String(name).toLowerCase() === 'content-type') explicitContentType = true;
      responseHeaders[name] = value;
      return reply;
    },
    get sent() { return sent; },
    json(data) { body = JSON.stringify(data); sent = true; return null; },
    send(data) { body = data; sent = true; return null; },
    redirect(url, status) { statusCode = status || 302; responseHeaders.location = url; body = 'Redirecting to ' + url; sent = true; return null; },
  };
  const startedAt = performance.now();
  let result;
  let hadError = false;
  const afterKey = Symbol.for('vura.after');
  if (Object.hasOwn(req, afterKey)) throw new Error('[vura] Request lifecycle already active');
  Object.defineProperty(req, afterKey, { value: null, writable: true, configurable: true });
  try {
    if (rejection) {
      statusCode = rejection.statusCode;
      body = rejection.body;
    } else {
      result = await runHooks(lifecycleHooks.onRequest, req, reply);
      if (result instanceof Response) statusCode = result.status;
    }
    if (routeSchema && !result && !sent && body === null) {
      const validationError = validateRequest(req, routeSchema);
      if (validationError) {
        statusCode = validationError.statusCode;
        body = JSON.stringify(validationError.body);
      }
    }
    if (!result && !sent && body === null) result = await handlerFn(req, reply);
    if (sent && body == null && !(result instanceof Response)) {
      result = new Response(null, { status: statusCode });
    }
  } catch (error) {
    hadError = true;
    statusCode = error && error[Symbol.for('vura.http-error')] === true && error.statusCode ? error.statusCode : 500;
    const handled = await runOnError(error, req, reply, lifecycleHooks.onError);
    if (!handled.handled && body === null) {
      body = JSON.stringify({ error: statusCode === 500 ? 'Internal Server Error' : (handled.error?.message || 'Request failed') });
    }
  } finally {
    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
    try {
      await runOnResponse(lifecycleHooks.onResponse, req, reply, { statusCode, durationMs, hadError });
    } finally {
      const queue = req[afterKey];
      delete req[afterKey];
      if (queue) await queue.finish();
    }
  }
  if (result instanceof Response && result.status !== 101 && !('webSocket' in result && result.webSocket)) {
    const merged = new Headers(result.headers);
    let changed = false;
    for (const [k, v] of Object.entries(reply.headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (lower === 'content-type' && !explicitContentType) continue;
      if (lower === 'set-cookie') {
        for (const item of Array.isArray(v) ? v : [v]) merged.append('set-cookie', String(item));
        changed = true;
      } else if (!merged.has(k)) {
        merged.set(k, String(v));
        changed = true;
      }
    }
    if (changed) result = new Response(result.body, { status: result.status, statusText: result.statusText, headers: merged });
  }
  return { result, statusCode, body, headers: reply.headers };
}`;
