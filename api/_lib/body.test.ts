import { describe, expect, it } from 'vitest';
import { readJsonBody, readOptionalJsonObject } from './body.js';
import { badRequest, HttpError } from './errors.js';

const post = (body: string) => new Request('https://drift.test/api/x', { method: 'POST', body });

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  return undefined;
}

function expectBadRequest(e: unknown): void {
  expect(e).toBeInstanceOf(HttpError);
  expect(e).toMatchObject({ status: 400, code: 'invalid_request', message: 'invalid_request' });
}

describe('badRequest', () => {
  it('is a 400 with the fixed invalid_request code and message', () => {
    expectBadRequest(badRequest());
  });
});

describe('readJsonBody', () => {
  it('returns any parsed JSON value', async () => {
    expect(await readJsonBody(post('{"a":1}'), 100)).toEqual({ a: 1 });
    expect(await readJsonBody(post('[1,2]'), 100)).toEqual([1, 2]);
    expect(await readJsonBody(post('null'), 100)).toBeNull();
  });

  it('accepts a body exactly at the limit and rejects one over it', async () => {
    const body = '"abcd"'; // 6 characters
    expect(await readJsonBody(post(body), 6)).toBe('abcd');
    expectBadRequest(await rejection(readJsonBody(post(body), 5)));
  });

  it('rejects an empty body (a body is required)', async () => {
    expectBadRequest(await rejection(readJsonBody(post(''), 100)));
  });

  it('rejects invalid JSON without echoing it', async () => {
    const e = await rejection(readJsonBody(post('{"secret": nope'), 100));
    expectBadRequest(e);
    expect(String((e as Error).message)).not.toContain('secret');
  });
});

describe('readOptionalJsonObject', () => {
  it('returns null for an empty or whitespace-only body', async () => {
    expect(await readOptionalJsonObject(post(''), 100)).toBeNull();
    expect(await readOptionalJsonObject(post('  \n\t'), 100)).toBeNull();
  });

  it('returns the parsed object', async () => {
    expect(await readOptionalJsonObject(post('{"reconnect":"x"}'), 100)).toEqual({ reconnect: 'x' });
  });

  it('rejects non-objects: arrays, null, and scalars', async () => {
    for (const body of ['[]', '[{"a":1}]', 'null', '1', '"s"', 'true']) {
      expectBadRequest(await rejection(readOptionalJsonObject(post(body), 100)));
    }
  });

  it('rejects invalid JSON', async () => {
    expectBadRequest(await rejection(readOptionalJsonObject(post('{'), 100)));
  });

  it('rejects an over-size body and accepts one exactly at the limit', async () => {
    expectBadRequest(await rejection(readOptionalJsonObject(post('{"a":"bcdefgh"}'), 10)));
    expect(await readOptionalJsonObject(post('{"a":1}'), 7)).toEqual({ a: 1 });
  });
});
