// Request-body parsing shared by the JSON routes. Every failure is the same
// 400 invalid_request: nothing about the body (its size, shape, or content)
// reaches an error, a log, or the client.

import { badRequest } from './errors.js';

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw badRequest();
  }
}

/** Read and parse a JSON body. The size limit is on the decoded text (in
 *  characters, never more than its byte length) and is checked before parsing.
 *  An empty body, an over-size body, or invalid JSON throws 400. Returns any
 *  JSON value; the caller validates its shape. */
export async function readJsonBody(request: Request, maxChars: number): Promise<unknown> {
  const text = await request.text();
  if (text.length > maxChars) throw badRequest();
  return parseJson(text);
}

/** For routes whose body is optional: an empty (or whitespace-only) body is
 *  `null`; otherwise the body must be a JSON object (not an array, `null`, or a
 *  scalar) within `maxChars`, or this throws 400. */
export async function readOptionalJsonObject(
  request: Request,
  maxChars: number,
): Promise<Record<string, unknown> | null> {
  const text = await request.text();
  if (text.trim() === '') return null;
  if (text.length > maxChars) throw badRequest();
  const raw = parseJson(text);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw badRequest();
  return raw as Record<string, unknown>;
}
