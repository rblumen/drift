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
