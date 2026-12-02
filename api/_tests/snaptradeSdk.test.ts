// The real SnapTrade SDK against a local stub server: timeouts, rate limits and
// error shapes are the SDK's, so a mock can't check them (#286).

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createSnapTradeApi } from '../_lib/snaptrade.js';

let server: Server;
let reply: { status: number; body: string } | null = null; // null: never answer
let requests = 0;
const api = (timeoutMs = 10_000) =>
  createSnapTradeApi({ basePath: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, timeoutMs });

beforeAll(async () => {
  vi.stubEnv('SNAPTRADE_CLIENT_ID', 'TEST-CLIENT');
  vi.stubEnv('SNAPTRADE_CONSUMER_KEY', 'test-consumer-key');
  server = createServer((_req, res) => {
    requests++;
    if (reply) res.writeHead(reply.status, { 'Content-Type': 'application/json' }).end(reply.body);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
});
afterAll(() => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  server.close();
});

describe('real SnapTrade SDK', () => {
  it('a rate limit fails at once, with its own code and no retries', async () => {
    reply = { status: 429, body: '{}' };
    requests = 0;
    await expect(api().listAccounts()).rejects.toMatchObject({ status: 503, code: 'snaptrade_rate_limited' });
    await expect(api().deleteConnection('c1')).rejects.toMatchObject({ code: 'snaptrade_rate_limited' });
    expect(requests).toBe(2);
  });

  it('a stalled call times out', async () => {
    reply = null;
    await expect(api(300).listAccounts()).rejects.toMatchObject({ code: 'snaptrade_unavailable' });
  });

  it('a null body is a failure', async () => {
    reply = { status: 200, body: 'null' };
    await expect(api().positions('a1')).rejects.toMatchObject({ code: 'snaptrade_unavailable' });
  });

  it('a connection SnapTrade no longer has is already removed', async () => {
    reply = { status: 404, body: '{}' };
    expect(await api().deleteConnection('c1')).toBe(false);
  });

  it('a normal reply comes through', async () => {
    reply = { status: 200, body: '[{"id":"a1"}]' };
    expect(await api().listAccounts()).toEqual([{ id: 'a1' }]);
  });
});
