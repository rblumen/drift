// Application-level encryption for secrets at rest, e.g. SnapTrade `userSecret`
// (spec-account-linking D10, §8).
//
// AES-256-GCM with a random 12-byte IV per encryption and a versioned keyring from
// TOKEN_ENC_KEYS: `v1:<base64 32 bytes>,v2:<base64 32 bytes>,…`. Encryption uses the
// highest version; decryption accepts any listed version, so rotation is: append
// `vN+1:…`, deploy, run the re-encryption script, and only then drop old versions.
//
// Output: `v<n>:` + base64(iv ‖ ciphertext ‖ tag).
//
// Threat model (§8): protects against a database-only leak. It does not protect
// against a compromised Vercel project, which holds both the key and DB access.
//
// Errors never include key material, ciphertext, or plaintext.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { env } from './env.js';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export type CryptoErrorCode = 'keyring_invalid' | 'unknown_key_version' | 'ciphertext_invalid' | 'decrypt_failed';

export class CryptoError extends Error {
  constructor(readonly code: CryptoErrorCode, message: string) {
    super(message);
    this.name = 'CryptoError';
  }
}

export interface Keyring {
  /** Highest version: used for every new encryption. */
  current: number;
  keys: ReadonlyMap<number, Buffer>;
}

/** Parse a TOKEN_ENC_KEYS value. Throws CryptoError('keyring_invalid') naming the
 *  offending entry's position or version, never its key. */
export function parseKeyring(raw: string): Keyring {
  const keys = new Map<number, Buffer>();
  const entries = raw.split(',').map(s => s.trim()).filter(s => s !== '');
  if (entries.length === 0) throw new CryptoError('keyring_invalid', 'TOKEN_ENC_KEYS has no keys');
  entries.forEach((entry, i) => {
    const m = /^v([1-9]\d{0,5}):(.+)$/.exec(entry);
    if (!m) throw new CryptoError('keyring_invalid', `TOKEN_ENC_KEYS entry ${i + 1} is not v<n>:<base64>`);
    const version = Number(m[1]);
    if (keys.has(version)) throw new CryptoError('keyring_invalid', `TOKEN_ENC_KEYS lists v${version} twice`);
    const key = BASE64.test(m[2]) ? Buffer.from(m[2], 'base64') : null;
    if (key === null || key.length !== KEY_BYTES) {
      throw new CryptoError('keyring_invalid', `TOKEN_ENC_KEYS v${version} is not base64 of ${KEY_BYTES} bytes`);
    }
    keys.set(version, key);
  });
  return { current: Math.max(...keys.keys()), keys };
}

let cached: { raw: string; keyring: Keyring } | null = null;

/** The keyring from TOKEN_ENC_KEYS, parsed once per distinct value. */
export function loadKeyring(): Keyring {
  const raw = env.tokenEncKeys();
  if (cached?.raw !== raw) cached = { raw, keyring: parseKeyring(raw) };
  return cached.keyring;
}

/** Encrypt with the newest key. `aad` (optional) binds the ciphertext to a context,
 *  e.g. a user ID, so it can't be swapped onto another row; decrypt must pass the
 *  same value. */
export function encrypt(plaintext: string, keyring: Keyring = loadKeyring(), aad?: string): string {
  const key = keyring.keys.get(keyring.current);
  if (!key) throw new CryptoError('unknown_key_version', `No key for v${keyring.current}`);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  if (aad !== undefined) cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v${keyring.current}:${Buffer.concat([iv, ciphertext, tag]).toString('base64')}`;
}

/** Decrypt a value from `encrypt`, with whichever listed key version it names.
 *  Tampering (or a wrong `aad`) throws CryptoError('decrypt_failed'). */
export function decrypt(payload: string, keyring: Keyring = loadKeyring(), aad?: string): string {
  const m = /^v([1-9]\d{0,5}):(.+)$/.exec(payload);
  if (!m || !BASE64.test(m[2])) throw new CryptoError('ciphertext_invalid', 'Ciphertext is not v<n>:<base64>');
  const version = Number(m[1]);
  const key = keyring.keys.get(version);
  if (!key) throw new CryptoError('unknown_key_version', `No key for v${version} in TOKEN_ENC_KEYS`);
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length < IV_BYTES + TAG_BYTES) throw new CryptoError('ciphertext_invalid', 'Ciphertext is too short');
  const iv = buf.subarray(0, IV_BYTES);
  const tag = buf.subarray(buf.length - TAG_BYTES);
  const ciphertext = buf.subarray(IV_BYTES, buf.length - TAG_BYTES);
  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    if (aad !== undefined) decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new CryptoError('decrypt_failed', 'Decryption failed (tampered data or wrong key)');
  }
}

/** True when the value was encrypted with an older key (re-encryption script). */
export function needsReencryption(payload: string, keyring: Keyring = loadKeyring()): boolean {
  const m = /^v(\d+):/.exec(payload);
  return m !== null && Number(m[1]) !== keyring.current;
}
