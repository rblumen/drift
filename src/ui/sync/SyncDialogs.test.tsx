// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DEFAULT_APP_STATE } from '../../store';
import type { PortfolioSync } from '../../sync/usePortfolioSync';
import type { SyncSnapshot } from '../../sync/remoteStore';
import { SyncDialogs } from './SyncDialogs';
import { SyncStatusBadge, lastEditedText } from './SyncStatusBadge';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
afterEach(async () => { await act(async () => { root?.unmount(); }); root = null; document.body.innerHTML = ''; });

function makeSync(snapshot: SyncSnapshot | null, active = true): PortfolioSync {
  return {
    active, snapshot,
    schedule: vi.fn(), chooseUpload: vi.fn(async () => {}), chooseReplace: vi.fn(),
    resolveConflict: vi.fn(), retry: vi.fn(), saveMapped: vi.fn(async () => {}),
  };
}

async function render(node: React.ReactNode) {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => { root!.render(node); });
}

const base: SyncSnapshot = { status: 'synced', portfolioId: null, householdId: null, remoteVersion: 0, unsynced: false, prompt: null, lastEdited: null, errorCode: null };

describe('ConflictDialog', () => {
  const local = { ...DEFAULT_APP_STATE, accounts: [{ id: 'a', name: 'A', institution: 'X', type: 'TAXABLE' as const }] };
  const remote = { ...DEFAULT_APP_STATE, freeCash: 5 };
  const snap: SyncSnapshot = {
    ...base, status: 'choice', unsynced: true,
    prompt: { kind: 'conflict', sections: ['accounts', 'cash'], editor: 'Sam', local, remote },
  };

  it('says who updated it and requires a pick for every section', async () => {
    const sync = makeSync(snap);
    await render(<SyncDialogs sync={sync} />);
    expect(document.body.textContent).toContain('Sam updated this portfolio');
    const apply = [...document.querySelectorAll('button')].find(b => b.textContent === 'Keep these versions')!;
    expect(apply.disabled).toBe(true);

    const radio = (section: string, side: string) =>
      document.querySelector<HTMLInputElement>(`input[name="sync-${section}"][value="${side}"]`)!;
    await act(async () => { radio('accounts', 'local').click(); });
    expect(apply.disabled).toBe(true);
    await act(async () => { radio('cash', 'remote').click(); });
    expect(apply.disabled).toBe(false);
    await act(async () => { apply.click(); });
    expect(sync.resolveConflict).toHaveBeenCalledWith({ accounts: 'local', cash: 'remote' });
  });

  it('names this user\'s other device when they made the other edit', async () => {
    await render(<SyncDialogs sync={makeSync({ ...snap, prompt: { ...snap.prompt!, editor: null } as SyncSnapshot['prompt'] })} />);
    expect(document.body.textContent).toContain('You updated this portfolio on another device');
  });
});

describe('first sign-in dialogs', () => {
  it('upload offer', async () => {
    const sync = makeSync({ ...base, status: 'choice', prompt: { kind: 'upload' } });
    await render(<SyncDialogs sync={sync} />);
    const upload = [...document.querySelectorAll('button')].find(b => b.textContent === 'Upload')!;
    await act(async () => { upload.click(); });
    expect(sync.chooseUpload).toHaveBeenCalledWith('upload');
  });

  it('nothing renders in guest mode', async () => {
    await render(<><SyncDialogs sync={makeSync(null, false)} /><SyncStatusBadge sync={makeSync(null, false)} /></>);
    expect(document.body.textContent).toBe('');
  });
});

describe('SyncStatusBadge', () => {
  it('shows "Not synced" while offline and retries on click', async () => {
    const sync = makeSync({ ...base, status: 'offline', unsynced: true, errorCode: 'network' });
    await render(<SyncStatusBadge sync={sync} />);
    const badge = document.querySelector<HTMLButtonElement>('[data-testid="sync-status"]')!;
    expect(badge.textContent).toBe('Not synced');
    await act(async () => { badge.click(); });
    expect(sync.retry).toHaveBeenCalled();
  });

  it('"Last edited by <name>, <time>"', () => {
    const now = new Date('2026-11-29T18:00:00');
    expect(lastEditedText({ name: 'Sam', byMe: false, at: new Date('2026-11-29T15:04:00').toISOString() }, now))
      .toMatch(/^Last edited by Sam, \d/);
    expect(lastEditedText({ name: null, byMe: true, at: new Date('2026-11-28T15:04:00').toISOString() }, now))
      .toMatch(/^Last edited by you, Nov 28, /);
  });
});
