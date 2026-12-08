// Errors that map to a JSON error response. `code` is a fixed, lowercase
// vocabulary safe for logs, Sentry and clients; `message` is never shown to
// clients and must carry no user or financial data either.

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string = code,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/** The one 400 every route uses for a malformed or invalid request. The code is
 *  fixed and names no field, so it leaks nothing about the input. */
export const badRequest = () => new HttpError(400, 'invalid_request');
