// A one-time note handed from one auth page to the next (e.g. /auth/confirm →
// /profile after an email change). In memory only: nothing is stored or put in
// the URL, and a reload simply drops it.
//
// Read with peekFlash() (safe in a useState initializer, which StrictMode may
// call twice) and clear with clearFlash() from an effect.

let pending: string | null = null;

export function setFlash(message: string): void {
  pending = message;
}

export function peekFlash(): string | null {
  return pending;
}

export function clearFlash(): void {
  pending = null;
}
