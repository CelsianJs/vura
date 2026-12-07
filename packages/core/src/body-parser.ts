/**
 * Request body parsing: `parseNodeBody` for the dev servers (dev.ts and the
 * Vite plugin), and `PARSE_BODY_SOURCE`, the same rules over a Web `Request`
 * as source text for the generated entries that cannot import core.
 */

import type { IncomingMessage } from 'node:http';

/** Default max body size: 1MB */
const DEFAULT_MAX_BODY_SIZE = 1024 * 1024;

export interface BodyParserOptions {
  /** Maximum body size in bytes (default: 1MB) */
  maxBodySize?: number;
}

/**
 * Parse the request body from a Node.js IncomingMessage.
 * Supports JSON and URL-encoded form data.
 * Returns null for GET/HEAD requests or empty bodies.
 */
export function parseNodeBody(
  req: IncomingMessage,
  options: BodyParserOptions = {},
): Promise<unknown> {
  const maxBodySize = options.maxBodySize ?? DEFAULT_MAX_BODY_SIZE;

  return new Promise((resolve, reject) => {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD') return resolve(null);

    // Pre-check Content-Length before starting to buffer
    const contentLength = req.headers['content-length'];
    if (contentLength != null) {
      const declared = parseInt(contentLength, 10);
      if (!isNaN(declared) && declared > maxBodySize) {
        req.destroy();
        reject(new Error('Content-Length exceeds limit'));
        return;
      }
    }

    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBodySize) {
        req.destroy();
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => resolve(null));
    req.on('end', () => {
      const data = Buffer.concat(chunks).toString();
      if (!data) return resolve(null);
      const ct = req.headers['content-type'] ?? '';
      if (ct.includes('application/json')) {
        try { resolve(JSON.parse(data)); } catch { resolve(null); }
      } else if (ct.includes('application/x-www-form-urlencoded')) {
        resolve(Object.fromEntries(new URLSearchParams(data)));
      } else {
        resolve(data);
      }
    });
  });
}

/**
 * `parseBody(request)` as source text, for the generated API entries that
 * cannot import core (`dist/functions/`, the Lambda and Cloudflare handlers):
 * JSON (null when malformed), a form as an object, any other body as text,
 * and null without a body.
 */
export const PARSE_BODY_SOURCE: string = `function parseBody(request) {
  const ct = request.headers.get('content-type') || '';
  if (!request.body) return Promise.resolve(null);
  if (ct.includes('application/json')) return request.json().catch(() => null);
  if (ct.includes('application/x-www-form-urlencoded')) return request.text().then(t => Object.fromEntries(new URLSearchParams(t)));
  return request.text();
}`;
