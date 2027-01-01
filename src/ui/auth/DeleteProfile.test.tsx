// @vitest-environment jsdom
//
// Profile → delete my Drift user profile (spec §5.8; households R8.4).
// Synthetic values only; the Supabase client and fetch are fakes.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterDelete, DeleteProfile, deleteProfileDeps } from './DeleteProfile';
import { saveState, DEFAULT_APP_STATE, loadState } from '../../store';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
const go = vi.fn();
let blockers: unknown[] = [];
const rpc = vi.fn(async (fn: string, _args?: unknown) => {
  if (fn === 'deletion_blockers') return { data: blockers, error: null };
  if (fn === 'set_member_role') { blockers = []; return { data: null, error: null }; }
  return { data: null, error: null };
});
const client = {
  rpc,
  auth: { getSession: async () => ({ data: { session: { access_token: 'tok' } }, error: null }) },
} as unknown as SupabaseClient;
let fetchMock: ReturnType<typeof vi.fn>;

const flush = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)); });
const button = (name: string) =>
  [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === name) as HTMLButtonElement | undefined;
const click = async (el: HTMLElement | undefined) => {
  expect(el).toBeDefined();
  await act(async () => { el!.click(); });
  await flush();
};
const type = async (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => { setter.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
};

beforeEach(() => {
  localStorage.clear();
  blockers = [];
  rpc.mockClear();
  go.mockClear();
  afterDelete.go = go;
  deleteProfileDeps.client = async () => client;
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function openSection() {
  await act(async () => { root.render(<DeleteProfile />); });
  await click(button('Delete my Drift user profile and all my data'));
}

describe('DeleteProfile', () => {
  it('needs the typed confirmation, then deletes, clears this browser and reloads', async () => {
    saveState(DEFAULT_APP_STATE);
    await openSection();
    const confirm = button('Delete my Drift user profile and all my data')!;
    expect(confirm.disabled).toBe(true);
    await type(container.querySelector('input[name="confirm-delete"]')!, 'delete');
    expect(confirm.disabled).toBe(false);
    await click(confirm);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/v1/me');
    expect(init.method).toBe('DELETE');
    expect(init.body).toBeUndefined();
    expect(go).toHaveBeenCalledTimes(1);
    expect(loadState()).toBeNull();
  });

  it('a failure deletes nothing here, says so, and can be retried', async () => {
    saveState(DEFAULT_APP_STATE);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'snaptrade_unavailable' }), { status: 502 }));
    await openSection();
    await type(container.querySelector('input[name="confirm-delete"]')!, 'DELETE');
    await click(button('Delete my Drift user profile and all my data'));
    expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/Nothing was deleted/);
    expect(go).not.toHaveBeenCalled();
    expect(loadState()).not.toBeNull();
    await click(button('Delete my Drift user profile and all my data'));
    expect(go).toHaveBeenCalledTimes(1);
  });

  it('asks for a new owner first when the user alone owns a shared household', async () => {
    blockers = [{
      household_id: 'b0000000-0000-4000-8000-000000000001', name: 'Shared',
      other_members: [{ user_id: 'a0000000-0000-4000-8000-000000000002', role: 'editor', display_name: 'Sam' }],
    }];
    await openSection();
    expect(container.textContent).toMatch(/need another owner/);
    expect(container.querySelector('input[name="confirm-delete"]')).toBeNull();
    await click(button('Make Sam an owner'));
    await click(button('Make owner'));
    expect(rpc).toHaveBeenCalledWith('set_member_role', {
      p_household_id: 'b0000000-0000-4000-8000-000000000001',
      p_user_id: 'a0000000-0000-4000-8000-000000000002',
      p_role: 'owner',
    });
    expect(container.querySelector('input[name="confirm-delete"]')).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('every button is a 44px touch target', async () => {
    await openSection();
    for (const b of container.querySelectorAll('button')) expect(b.className).toMatch(/min-h-\[44px\]/);
  });
});
