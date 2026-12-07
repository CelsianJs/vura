/**
 * Vura Input Validation — Optional Zod Integration
 *
 * Provides schema-based request validation for route handlers.
 * Uses Zod as a peer dependency — validation works with any Zod-compatible
 * schema, but doesn't require Zod at runtime if no schemas are declared.
 *
 * Usage:
 *   import { z } from 'zod';
 *   import { defineSchema, validate } from '@celsian/vura-core';
 *
 *   export const schema = defineSchema({
 *     body: z.object({ name: z.string(), email: z.string().email() }),
 *     query: z.object({ page: z.coerce.number().optional() }),
 *     params: z.object({ id: z.string() }),
 *   });
 *
 *   // In handler: req.parsedBody is the validated+typed body ({ name: string; email: string })
 */

import type { ThenRequest, ThenReply } from './handler.js';

// ─── Types ───

/**
 * A Zod-compatible schema interface.
 * We don't import Zod directly — any object with .parse() and .safeParse()
 * methods will work, so the app picks its own Zod version. Zod 3 and Zod 4
 * both fit: Zod 4 types an issue path as `PropertyKey[]`, symbols included.
 */
export interface ZodLikeSchema<T = unknown> {
  parse(data: unknown): T;
  safeParse(data: unknown): {
    success: boolean;
    data?: T;
    error?: {
      issues: Array<{
        path: PropertyKey[];
        message: string;
        code?: string;
      }>;
      message?: string;
    };
  };
}

/**
 * Schema definition for request validation.
 * Each field is optional — only declared schemas are validated.
 */
export interface RouteSchema<
  TBody = unknown,
  TQuery = unknown,
  TParams = unknown,
> {
  /** Schema for request body (POST, PUT, PATCH) */
  body?: ZodLikeSchema<TBody>;
  /** Schema for query string parameters */
  query?: ZodLikeSchema<TQuery>;
  /** Schema for route parameters */
  params?: ZodLikeSchema<TParams>;
}

/**
 * Validated request data — typed from schemas.
 */
export interface ValidatedData<
  TBody = unknown,
  TQuery = unknown,
  TParams = unknown,
> {
  body: TBody;
  query: TQuery;
  params: TParams;
}

/**
 * Validation error with structured details.
 */
export interface ValidationError {
  /** Which part of the request failed validation */
  target: 'body' | 'query' | 'params';
  /** Human-readable error messages */
  issues: Array<{
    path: string;
    message: string;
    code?: string;
  }>;
}

/**
 * Result of validation attempt.
 */
export interface ValidationResult<
  TBody = unknown,
  TQuery = unknown,
  TParams = unknown,
> {
  success: boolean;
  data?: ValidatedData<TBody, TQuery, TParams>;
  errors?: ValidationError[];
}

// ─── Public API ───

/**
 * Define a validation schema for a route handler.
 * Returns the schema object with proper typing for TypeScript inference.
 *
 * @example
 * ```ts
 * import { z } from 'zod';
 * import { defineSchema } from '@celsian/vura-core';
 *
 * export const schema = defineSchema({
 *   body: z.object({
 *     name: z.string().min(1),
 *     email: z.string().email(),
 *   }),
 *   query: z.object({
 *     page: z.coerce.number().default(1),
 *   }),
 * });
 * // In handler: req.parsedBody is the validated body, req.parsedQuery the
 * // validated+coerced query (req.query keeps the raw strings)
 * ```
 */
export function defineSchema<
  TBody = unknown,
  TQuery = unknown,
  TParams = unknown,
>(
  schema: RouteSchema<TBody, TQuery, TParams>,
): RouteSchema<TBody, TQuery, TParams> {
  return schema;
}

/**
 * The request fields validation reads, and replaces with the schema's output
 * on success. A `CelsianRequest` (or `ThenRequest`) is one; so is the plain
 * object a task payload is validated through.
 */
export interface ValidatableRequest {
  parsedBody?: unknown;
  query?: unknown;
  params?: unknown;
  parsedQuery?: unknown;
  validated?: { body: unknown; query: unknown; params: unknown };
}

/**
 * Validate a request against a schema definition.
 * Returns a result with typed validated data or structured errors.
 *
 * Called automatically by the framework when a route exports a `schema`.
 * Can also be called manually in handlers for custom validation flows.
 */
export function validate<
  TBody = unknown,
  TQuery = unknown,
  TParams = unknown,
>(
  req: ValidatableRequest,
  schema: RouteSchema<TBody, TQuery, TParams>,
): ValidationResult<TBody, TQuery, TParams> {
  const errors: ValidationError[] = [];
  let body: TBody = req.parsedBody as TBody;
  let query: TQuery = req.query as TQuery;
  let params: TParams = req.params as TParams;

  // Validate body
  if (schema.body) {
    const result = schema.body.safeParse(req.parsedBody);
    if (!result.success) {
      errors.push(formatError('body', result.error!));
    } else {
      body = result.data as TBody;
    }
  }

  // Validate query
  if (schema.query) {
    const result = schema.query.safeParse(req.query);
    if (!result.success) {
      errors.push(formatError('query', result.error!));
    } else {
      query = result.data as TQuery;
    }
  }

  // Validate params
  if (schema.params) {
    const result = schema.params.safeParse(req.params);
    if (!result.success) {
      errors.push(formatError('params', result.error!));
    } else {
      params = result.data as TParams;
    }
  }

  if (errors.length > 0) {
    return { success: false, errors };
  }

  return {
    success: true,
    data: { body, query, params },
  };
}

/**
 * Create middleware that validates requests and returns 400 on failure.
 * Attaches validated data to req.validated on success.
 *
 * @returns Handler wrapper that validates before calling the inner handler.
 */
export function withValidation<
  TBody = unknown,
  TQuery = unknown,
  TParams = unknown,
>(
  schema: RouteSchema<TBody, TQuery, TParams>,
  handler: (
    req: ThenRequest & { validated: ValidatedData<TBody, TQuery, TParams> },
    reply: ThenReply,
  ) => unknown | Promise<unknown>,
): (req: ThenRequest, reply: ThenReply) => unknown | Promise<unknown> {
  return (req: ThenRequest, reply: ThenReply) => {
    const result = validate(req, schema);
    if (!result.success) {
      return reply.status(400).json(formatValidationResponse(result.errors!));
    }

    // Attach validated data to request
    const validatedReq = req as ThenRequest & {
      validated: ValidatedData<TBody, TQuery, TParams>;
    };
    validatedReq.validated = result.data!;

    return handler(validatedReq, reply);
  };
}

/**
 * Validate a request and attach validated data, returning errors if validation fails.
 * Used internally by the framework's automatic validation.
 * Returns null on success (data attached to req), or an error response object on failure.
 */
export function validateRequest<
  TBody = unknown,
  TQuery = unknown,
  TParams = unknown,
>(
  req: ValidatableRequest,
  schema: RouteSchema<TBody, TQuery, TParams>,
): { statusCode: number; body: unknown } | null {
  const result = validate(req, schema);
  if (!result.success) {
    return {
      statusCode: 400,
      body: formatValidationResponse(result.errors!),
    };
  }

  const data = result.data!;
  req.validated = data;
  req.parsedBody = data.body;
  // `body` is a getter with no setter, on Request.prototype and on a request
  // applyThenCompat patched, so assigning it throws in strict mode. Define it.
  Object.defineProperty(req, 'body', { value: data.body, configurable: true, writable: true });
  // Match the celsian runtime: once a query schema has run, `req.query` holds
  // the validated+coerced output, not the raw strings. Reading the ergonomic
  // property must never hand back input that skipped the schema you declared.
  // `req.parsedQuery` is the explicitly-typed alias. Only assigned when the
  // schema actually declares a query (mirrors the adapter templates).
  if (schema.query) {
    req.parsedQuery = data.query;
    req.query = data.query;
  }
  req.params = data.params;
  return null;
}

// ─── Task input validation ───

/**
 * A task file's optional `export const input` — either a bare Zod-like schema
 * (the whole payload is validated against it) or a `defineSchema()` RouteSchema
 * (the payload is validated against its `body`).
 */
export type TaskInputSchema = ZodLikeSchema | RouteSchema;

/**
 * Result of validating a task payload against an `input` schema.
 * On success, `value` is the (possibly coerced) payload; on failure, `body` is
 * the validation kit's standard error shape and `status` is 400.
 */
export type TaskInputValidation =
  | { ok: true; value: unknown }
  | {
      ok: false;
      status: 400;
      body: { error: string; code: string; details: ValidationError[] };
    };

/**
 * Validate a task payload against the task file's optional `export const input`.
 *
 * Accepts both authoring shapes:
 *   - `export const input = z.object({...})`             → payload validated directly
 *   - `export const input = defineSchema({ body: ... })` → payload validated against `.body`
 *
 * Returns the (possibly coerced) value on success, or a 400 carrying the
 * validation kit's standard error body (`{ error, code: 'VALIDATION_FAILED',
 * details }`) on failure. A missing or unrecognised schema is a pass-through
 * no-op, so tasks without an `input` export are never blocked.
 *
 * Used by the task executor before invoking a handler, so validation failures
 * short-circuit with a 400 and consume no retry attempts.
 */
export function validateTaskInput(
  payload: unknown,
  input: unknown,
): TaskInputValidation {
  const schema = normalizeTaskSchema(input);
  if (!schema) return { ok: true, value: payload };

  // Reuse the standard request validator against a synthesized request-like
  // object. Task payloads map to `body`; query/params are unused for tasks.
  const reqLike: ValidatableRequest = { parsedBody: payload, query: {}, params: {} };
  const err = validateRequest(reqLike, schema);
  if (err) {
    return {
      ok: false,
      status: 400,
      body: err.body as { error: string; code: string; details: ValidationError[] },
    };
  }
  return { ok: true, value: reqLike.parsedBody };
}

/**
 * Normalize a task `input` export into a RouteSchema the validator understands.
 * Returns null for missing or unrecognised shapes (validation is skipped).
 */
function normalizeTaskSchema(input: unknown): RouteSchema | null {
  if (!input || typeof input !== 'object') return null;
  const asRecord = input as Record<string, unknown>;
  // Bare Zod-like schema → validate the payload as the body.
  if (typeof asRecord.safeParse === 'function') {
    return { body: input as ZodLikeSchema };
  }
  // defineSchema() RouteSchema → validate as declared.
  if ('body' in asRecord || 'query' in asRecord || 'params' in asRecord) {
    return input as RouteSchema;
  }
  return null;
}

// ─── Internal ───

function formatError(
  target: ValidationError['target'],
  error: NonNullable<ReturnType<ZodLikeSchema['safeParse']>['error']>,
): ValidationError {
  return {
    target,
    issues: error.issues.map(issue => ({
      // String() because join() throws on a symbol segment.
      path: issue.path.map(segment => String(segment)).join('.'),
      message: issue.message,
      ...(issue.code ? { code: issue.code } : {}),
    })),
  };
}

/**
 * Format validation errors into a client-friendly response.
 */
function formatValidationResponse(errors: ValidationError[]): {
  error: string;
  code: string;
  details: ValidationError[];
} {
  // Build a summary message
  const targets = errors.map(e => e.target);
  const issueCount = errors.reduce((acc, e) => acc + e.issues.length, 0);
  const message = `Validation failed: ${issueCount} issue${issueCount > 1 ? 's' : ''} in ${targets.join(', ')}`;

  return {
    error: message,
    code: 'VALIDATION_FAILED',
    details: errors,
  };
}

/**
 * Source for the generated entries that cannot import core (`dist/functions/`,
 * the Lambda and Cloudflare handlers): `validateRequest(req, schema)` on the
 * plain request object those entries build. It returns null on success, or a
 * 400 result whose body is exactly what the Node server answers for the same
 * route and request. That body comes from `@celsian/core`'s ValidationError:
 * the first failing target (body, then query, then params) and its issues, as
 * `{ error, message, statusCode, code: 'VALIDATION_FAILED', issues }`. A
 * client therefore sees one validation error shape on every target.
 */
export const VALIDATE_REQUEST_SOURCE: string = `function validationFailure(error) {
  const issues = error && Array.isArray(error.issues)
    ? error.issues.map((issue) => ({
        message: issue.message,
        // Symbol path segments do not survive JSON, as in @celsian/schema.
        path: Array.isArray(issue.path)
          ? issue.path.map((segment) => (typeof segment === 'symbol' ? segment.toString() : segment))
          : undefined,
      }))
    : [{ message: 'Zod schema reported a failed parse without an error object.' }];
  const bullets = issues.map((issue) =>
    '\\u2022 ' + (issue.path && issue.path.length ? issue.path.join('.') + ': ' : '') + issue.message);
  return {
    statusCode: 400,
    body: {
      error: 'Validation failed',
      message: issues.length ? 'Validation failed: ' + bullets.join(' ') : 'Validation failed',
      statusCode: 400,
      code: 'VALIDATION_FAILED',
      issues,
    },
  };
}

function validateRequest(req, schema) {
  if (schema.body) {
    const result = schema.body.safeParse(req.parsedBody);
    if (!result.success) return validationFailure(result.error);
    req.parsedBody = result.data;
    req.body = result.data;
  }
  if (schema.query) {
    const result = schema.query.safeParse(req.query);
    if (!result.success) return validationFailure(result.error);
    // The validated, coerced output replaces req.query, so reading it never
    // hands back input that skipped the schema. req.parsedQuery is the alias.
    req.parsedQuery = result.data;
    req.query = result.data;
  }
  if (schema.params) {
    const result = schema.params.safeParse(req.params);
    if (!result.success) return validationFailure(result.error);
    req.params = result.data;
  }
  req.validated = {
    body: req.parsedBody,
    query: schema.query ? req.parsedQuery : req.query,
    params: req.params,
  };
  return null;
}`;
