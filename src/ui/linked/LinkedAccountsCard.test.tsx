// @vitest-environment jsdom
// Synthetic data only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Linking } from '../../sync/useLinking';
import type { LinkedState } from '../../sync/useLinkedData';
import type { OwnAccount } from '../../sync/linkedApi';
import type { Position } from '../../engine/types';
import { LinkedAccountsCard } from './LinkedAccountsCard';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.parse('2026-12-10T12:00:00Z');
const own = (o: Partial<OwnAccount> = {}): OwnAccount => ({
  id: 'l1', loginId: 'c1', institution: 'Example', name: 'My Roth IRA', accountType: null, mask: '1234',
  lastSyncedAt: '2026-12-10T00:00:00Z', holdingsComplete: true, portfolioId: 'p1', ...o,
});
const fns = {
  connect: vi.fn(async () => {}), sync: vi.fn(async () => {}), use: vi.fn(async () => true),
  unlink: vi.fn(async () => true), stopUsing: vi.fn(async () => true), remove: vi.fn(async () => true),
};
const removeOldRows = vi.fn();
const setAutoSync = vi.fn();
let root: Root;
let box: HTMLElement;

interface Opt { account?: Partial<OwnAccount>; mapped?: string | null; status?: LinkedState['status']; positions?: Position[]; synced?: string[]; conn?: 'ok' | 'needs_reauth' | 'none'; alsoFeeding?: OwnAccount[] }
async function render(o: Opt = {}) {
  const a = own(o.account);
  const linking: Linking = {
    available: true, busy: null, message: null, accounts: [a], ...fns,
    connections: o.conn === 'none' ? [] : [{ id: 'c1', institution: 'Example', status: o.conn ?? 'ok', created_at: '', accounts: 1, last_synced_at: null }],
  };
  const linked: LinkedState = {
    status: o.status ?? 'ready', holdings: [], times: new Map(), completeIds: new Set(), unloadedIds: new Set(), withheld: false, refresh: async () => {},
    data: { holdings: [], accounts: [{ ...a, accountId: o.mapped ?? null }, ...(o.alsoFeeding ?? []).map(x => ({ ...x, accountId: o.mapped ?? null }))] },
  };
  await act(async () => root.render(
    // Both halves of linking (#378): the "Link a brokerage" source, then the Connections card.
    <>
      {(['add', 'connections'] as const).map(view => (
        <LinkedAccountsCard
          key={view} view={view}
          linking={linking} linked={linked} portfolioId="p1" now={NOW}
          accounts={[{ id: 'roth', name: 'Roth', institution: 'X', type: 'ROTH_IRA' }]}
          positions={o.positions ?? []} synced={new Set(o.synced ?? [])} autoSync setAutoSync={setAutoSync} removeOldRows={removeOldRows}
        />
      ))}
    </>,
  ));
}
const button = (t: string) => [...box.querySelectorAll('button')].find(b => b.textContent === t)!;
const click = (t: string) => act(async () => button(t).click());
async function choose(label: RegExp, value: string) {
  const el = [...box.querySelectorAll('select')].find(s => label.test(s.getAttribute('aria-label')!))!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

beforeEach(() => {
  Object.values(fns).forEach(f => f.mockClear());
  removeOldRows.mockClear();
  box = document.body.appendChild(document.createElement('div'));
  root = createRoot(box);
});
afterEach(async () => { await act(async () => root.unmount()); box.remove(); });

describe('LinkedAccountsCard', () => {
  it("says linked data is stored on Drift's servers, before and after the first connection (#337)", async () => {
    await render({ conn: 'none' });
    expect(box.textContent).toMatch(/stored on Drift’s servers/);
    await render();
    expect(box.textContent).toMatch(/stored on Drift’s servers/);
  });

  it('linking over manual rows says they will be replaced', async () => {
    await render({ positions: [{ accountId: 'roth', ticker: 'A', marketValue: 1 }] });
    await choose(/Account for/, 'roth');
    expect(box.textContent).toMatch(/Replaces 1 position in Roth with the synced positions, even if it is newer. Locks are kept, and a backup is kept in this browser./);
    await click('Replace positions and link');
    expect(fns.use).toHaveBeenCalledWith(expect.objectContaining({ id: 'l1' }), { kind: 'existing', accountId: 'roth' });
  });

  it('a new account is prefilled with the suggested type, and needs one', async () => {
    await render();
    await choose(/Account for/, '__new__');
    await click('Link');
    expect(fns.use).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'new', name: 'My Roth IRA', type: 'ROTH_IRA' }));
    await choose(/type/, '');
    expect(button('Link').disabled).toBe(true);
  });

  it('never read: cannot be linked', async () => {
    await render({ account: { lastSyncedAt: null } });
    expect(box.querySelector('select')).toBeNull();
    expect(box.textContent).toContain('Not read yet');
  });

  it('a mapping to a deleted account asks again', async () => {
    await render({ mapped: 'deleted' });
    expect(box.querySelector('select')).not.toBeNull();
  });

  it('unlinking asks for intent', async () => {
    await render({ mapped: 'roth', synced: ['roth'] });
    await click('Unlink');
    expect(fns.unlink).not.toHaveBeenCalled();
    await click('Unlink and remove account');
    expect(fns.unlink).toHaveBeenCalledWith(['roth'], 'remove');
    await click('Unlink');
    await click('Unlink, keep last snapshot');
    expect(fns.unlink).toHaveBeenLastCalledWith(['roth'], 'keep');
  });

  it('unlinking an account two linked accounts feed names both (#317)', async () => {
    await render({ mapped: 'roth', synced: ['roth'], alsoFeeding: [own({ id: 'l2', loginId: 'c2', institution: 'Other', name: 'Spouse Roth', mask: '9876' })] });
    await click('Unlink');
    expect(box.textContent).toContain('Unlink Roth? All 2 linked accounts feeding it stop syncing into it: Example My Roth IRA ••1234, Other Spouse Roth ••9876. Their connections stay.');
    await click('Unlink, keep last snapshot');
    expect(fns.unlink).toHaveBeenLastCalledWith(['roth'], 'keep');
  });

  it('unlinking an account one linked account feeds keeps the short prompt', async () => {
    await render({ mapped: 'roth', synced: ['roth'] });
    await click('Unlink');
    expect(box.textContent).toContain('Unlink Roth? It stops syncing. The connection to Example stays.');
  });

  it('removing a connection names what it feeds and says to wait', async () => {
    await render({ mapped: 'roth', synced: ['roth'] });
    await click('Remove');
    expect(box.textContent).toMatch(/It feeds Roth.*Wait up to a day/);
    await click('Unlink, keep last snapshot');
    expect(fns.remove).toHaveBeenCalledWith('c1', ['roth'], 'keep');
  });

  it('until linked data loads, nothing can be linked, unlinked or removed', async () => {
    await render({ mapped: 'roth', status: 'loading' });
    expect([button('Unlink').disabled, button('Remove').disabled]).toEqual([true, true]);
  });

  it('reconnects in place', async () => {
    await render({ conn: 'needs_reauth' });
    expect(box.textContent).toContain('Needs re-authentication');
    await click('Reconnect');
    expect(fns.connect).toHaveBeenCalledWith('c1');
  });

  it('shows incomplete and stale accounts, and asks about hidden older rows', async () => {
    await render({
      mapped: 'roth', synced: ['roth'], account: { holdingsComplete: false, lastSyncedAt: '2026-12-05T00:00:00Z' },
      positions: [{ accountId: 'roth', ticker: 'A', marketValue: 1 }],
    });
    expect(box.textContent).toMatch(/Incomplete.*Last synced 5 days ago.*1 older row you entered for Roth is hidden/);
    expect([...box.querySelectorAll('span')].find(s => s.textContent === 'Last synced 5 days ago')!.className).toContain('text-warn');
    await click('Remove older rows');
    expect(removeOldRows).toHaveBeenCalledWith('roth');
  });

  it('your newer rows are labeled, not hidden rows', async () => {
    await render({ mapped: 'roth', positions: [{ accountId: 'roth', ticker: 'A', marketValue: 1 }] });
    expect(box.textContent).toContain('Your positions are newer');
    expect(box.textContent).not.toContain('hidden');
  });

  it('turns automatic sync off', async () => {
    await render();
    await act(async () => box.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    expect(setAutoSync).toHaveBeenCalledWith(false);
  });
});
