// @vitest-environment jsdom
//
// The Accounts screen also holds each account's positions and every way to add
// them (issues #355, #378): one screen instead of Accounts then Positions.
import { describe, it, expect } from 'vitest';
import { act, useState, type ReactNode } from 'react';
import { AccountsPanel } from './AccountsPanel';
import type { Account, Position } from '../engine/types';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { mount, container } from '../testkit/render';

const ACCOUNTS: Account[] = [
  { id: 'a1', name: 'Joint Brokerage', institution: 'Schwab', type: 'TAXABLE' },
  { id: 'a2', name: 'Alex Roth', institution: 'Fidelity', type: 'ROTH_IRA' },
];
const POSITIONS: Position[] = [
  { accountId: 'a1', ticker: 'VTI', marketValue: 7500 },
  { accountId: 'a2', ticker: 'VXUS', marketValue: 2500 },
];

let latest: { accounts: Account[]; positions: Position[] } = { accounts: [], positions: [] };

interface Extra {
  linkSource?: ReactNode;
  startOnLink?: boolean;
  connections?: ReactNode;
  linkedSource?: ReadonlyMap<string, 'synced' | 'manual'>;
}

function Harness({ a0, p0, extra }: { a0: Account[]; p0: Position[]; extra: Extra }) {
  const [accounts, setAccounts] = useState(a0);
  const [positions, setPositions] = useState(p0);
  latest = { accounts, positions };
  return (
    <AccountsPanel
      accounts={accounts} setAccounts={setAccounts}
      people={[]} setPeople={() => {}}
      onDeleteAccount={id => setPositions(ps => ps.filter(p => p.accountId !== id))}
      freeCash={0} setFreeCash={() => {}}
      plannedWithdrawal={0} setPlannedWithdrawal={() => {}}
      onLoadSample={() => {}}
      positions={positions}
      setPositions={p => { setPositions(p); }}
      addAccounts={created => setAccounts(prev => [...prev, ...created])}
      {...extra}
    />
  );
}

const render = (a0 = ACCOUNTS, p0 = POSITIONS, extra: Extra = {}) =>
  mount(<Harness a0={a0} p0={p0} extra={extra} />);

const text = () => container!.textContent ?? '';
const byLabel = (label: string) => container!.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });
const sourceTabs = () => [...container!.querySelectorAll('[aria-label="Holdings source"] [role="tab"]')];
const button = (label: string) => [...container!.querySelectorAll('button')].find(b => b.textContent?.trim() === label);

describe('Accounts screen with holdings (#355)', () => {
  it("shows each account's value, share and positions in its own row", async () => {
    await render();
    expect(text()).toContain('$7,500');
    expect(text()).toContain('75.0%');
    expect(text()).toContain('25.0%');
    expect(byLabel('Remove VTI')).not.toBeNull();
    expect(byLabel('Remove VXUS')).not.toBeNull();
    expect(byLabel('Add position to Alex Roth')).not.toBeNull();
    // Every column says what it is.
    const heads = [...container!.querySelectorAll('th')].map(h => h.textContent);
    expect(heads).toEqual(expect.arrayContaining(['Ticker', 'Description', 'Market value', 'Price', 'Cost basis', 'Lock']));
    expect(text()).toContain('Value');
    expect(text()).toContain('Share');
  });

  it('shows the edit time, not the sync time, for a hand-edited linked account (#387)', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const synced = Date.now() - 3 * DAY;
    await render(ACCOUNTS, [
      { accountId: 'a1', ticker: 'VTI', marketValue: 7500, lastUpdatedAt: synced + 1, editedAt: Date.now() },
      { accountId: 'a2', ticker: 'VXUS', marketValue: 2500, lastUpdatedAt: synced },
    ]);
    expect(text()).toContain('Updated just now');
    expect(text()).toContain('Updated 3 days ago');
  });

  it('collapses and expands one account without touching the others', async () => {
    await render();
    await click(byLabel('Hide details for Joint Brokerage'));
    expect(byLabel('Remove VTI')).toBeNull();
    expect(byLabel('Remove VXUS')).not.toBeNull();
    await click(byLabel('Show details for Joint Brokerage'));
    expect(byLabel('Remove VTI')).not.toBeNull();
  });

  it('removes a position from its account row', async () => {
    await render();
    await click(byLabel('Remove VTI'));
    expect(latest.positions.map(p => p.ticker)).toEqual(['VXUS']);
  });

  it('keeps Add holdings one click away once there are positions', async () => {
    await render();
    expect(sourceTabs()).toHaveLength(0);
    await click(button('Add holdings'));
    expect(sourceTabs().map(t => t.textContent)).toEqual(['Import from file', 'Class totals', 'Manual entry']);
    // The pane's own title collapses it again; the pane stays in place.
    expect(button('Add holdings')!.getAttribute('aria-expanded')).toBe('true');
    await click(button('Add holdings'));
    expect(sourceTabs()).toHaveLength(0);
    expect(button('Add holdings')!.getAttribute('aria-expanded')).toBe('false');
  });

  it('opens Add holdings by itself while nothing is held, even with no accounts', async () => {
    await render([], []);
    expect(text()).toContain('No accounts yet');
    expect(sourceTabs().length).toBeGreaterThan(0);
  });

  it('stays the plain account list when no positions are passed', async () => {
    await mount(
      <AccountsPanel
        accounts={ACCOUNTS} setAccounts={() => {}} people={[]} setPeople={() => {}}
        onDeleteAccount={() => {}} freeCash={0} setFreeCash={() => {}}
        plannedWithdrawal={0} setPlannedWithdrawal={() => {}} onLoadSample={() => {}}
      />,
    );
    expect(text()).toContain('Joint Brokerage');
    expect(button('Add holdings')).toBeUndefined();
    expect(byLabel('Add position to Alex Roth')).toBeNull();
  });
});

describe('one menu for every way to add holdings (#378)', () => {
  it('offers linking as the first source only when it is available', async () => {
    await render([], [], { linkSource: <p>link-source-body</p> });
    expect(sourceTabs().map(t => t.textContent)).toEqual(
      ['Link a brokerage', 'Import from file', 'Class totals', 'Manual entry'],
    );
    // A file is still the default; linking shows when chosen.
    expect(text()).not.toContain('link-source-body');
    await click(sourceTabs()[0]);
    expect(text()).toContain('link-source-body');
  });

  it('opens on linking when returning from the connection portal', async () => {
    await render(ACCOUNTS, POSITIONS, { linkSource: <p>link-source-body</p>, startOnLink: true });
    expect(sourceTabs()[0].getAttribute('aria-selected')).toBe('true');
    expect(text()).toContain('link-source-body');
  });

  it('marks linked accounts on their rows and shows the connections below', async () => {
    await render(ACCOUNTS, POSITIONS, {
      linkedSource: new Map([['a1', 'synced'], ['a2', 'manual']]),
      connections: <p>connections-card</p>,
    });
    expect(text()).toContain('Synced');
    expect(text()).toContain('Yours until next sync');
    expect(text()).toContain('connections-card');
  });
});

// PR 386 review: accounts are removed on the screen that adds holdings.
describe('removing an account while Add holdings is open', () => {
  const setInput = (el: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const dialogButton = (label: string) =>
    [...document.querySelectorAll('[role="alertdialog"] button, [role="dialog"] button')].find(b => b.textContent?.trim() === label);

  it('manual entry never saves a row under the removed account', async () => {
    await render();
    await click(button('Add holdings'));
    await click(sourceTabs().find(t => t.textContent === 'Manual entry'));
    // The first account is the target; remove it.
    await click(byLabel('Remove Joint Brokerage'));
    await click(dialogButton('Remove'));
    expect(latest.accounts.map(a => a.id)).toEqual(['a2']);

    await setInput(container!.querySelector('input[placeholder="VTI"]') as HTMLInputElement, 'BND');
    await setInput(container!.querySelector('input[placeholder="10000"]') as HTMLInputElement, '300');
    await click(button('Add'));
    const added = latest.positions.find(p => p.ticker === 'BND');
    expect(added?.accountId).toBe('a2');
    expect(latest.positions.every(p => latest.accounts.some(a => a.id === p.accountId))).toBe(true);
  });
});

describe('importing from an empty Accounts screen', () => {
  it('creates the accounts and shows their positions in their rows', async () => {
    await render([], []);
    const csv = readFileSync(resolve(__dirname, '../data/fixtures/fidelity-multi-sample.csv'), 'utf8');
    const input = container!.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, 'files', { configurable: true, value: [new File([csv], 'f.csv', { type: 'text/csv' })] });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    for (let i = 0; i < 50 && !text().includes('Review import'); i++) {
      await act(async () => { await new Promise(r => setTimeout(r, 10)); });
    }
    expect(text()).toContain('Creates new account Fidelity Roth IRA');
    await click(button('Confirm import'));
    expect(latest.accounts.map(a => a.type)).toEqual(['TRADITIONAL_IRA', 'ROTH_IRA']);
    expect(latest.positions.length).toBeGreaterThan(0);
    expect(byLabel('Hide details for Fidelity Roth IRA')).not.toBeNull();
    expect(byLabel(`Remove ${latest.positions[0].ticker}`)).not.toBeNull();
  });
});

describe('returning from the connection portal (PR 386 review)', () => {
  it('opens on linking even when linking becomes available after the first render', async () => {
    function Late() {
      const [ready, setReady] = useState(false);
      return (
        <>
          <button onClick={() => setReady(true)}>make-ready</button>
          <AccountsPanel
            accounts={ACCOUNTS} setAccounts={() => {}} people={[]} setPeople={() => {}}
            onDeleteAccount={() => {}} freeCash={0} setFreeCash={() => {}}
            plannedWithdrawal={0} setPlannedWithdrawal={() => {}} onLoadSample={() => {}}
            positions={POSITIONS} setPositions={() => {}} startOnLink
            linkSource={ready ? <p>link-source-body</p> : undefined}
          />
        </>
      );
    }
    await mount(<Late />);
    expect(text()).not.toContain('link-source-body');
    await click(button('make-ready'));
    expect(sourceTabs()[0].getAttribute('aria-selected')).toBe('true');
    expect(text()).toContain('link-source-body');
    // Choosing another source afterwards sticks.
    await click(sourceTabs()[1]);
    expect(text()).not.toContain('link-source-body');
  });
});

describe('collapse or expand every account at once (#403)', () => {
  it('collapses all, then expands all', async () => {
    await render();
    expect(text()).toContain('VTI');
    expect(text()).toContain('VXUS');
    await click(button('Collapse all'));
    expect(text()).not.toContain('VTI');
    expect(text()).not.toContain('VXUS');
    await click(button('Expand all'));
    expect(text()).toContain('VTI');
    expect(text()).toContain('VXUS');
  });

  it('offers Collapse all while any account is open', async () => {
    await render();
    await click(byLabel('Hide details for Joint Brokerage'));
    expect(button('Collapse all')).toBeTruthy();
    expect(button('Expand all')).toBeUndefined();
  });

  it('is not offered for a single account', async () => {
    await render([ACCOUNTS[0]], [POSITIONS[0]]);
    expect(button('Collapse all')).toBeUndefined();
  });
});

describe('typing an institution that is not listed (#403)', () => {
  const setValue = (el: Element | null, value: string) => act(async () => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el!.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });

  it('saves the typed name and offers it for the next account', async () => {
    await render();
    await click(button('+ Add account'));
    await setValue(byLabel('Account name'), 'Credit Union IRA');
    await setValue(byLabel('Institution'), '__add__');
    await setValue(byLabel('New institution name'), 'Lakeside Credit Union');
    await click(button('Add'));
    expect(latest.accounts.at(-1)?.institution).toBe('Lakeside Credit Union');

    await click(button('+ Add account'));
    const options = [...byLabel('Institution')!.querySelectorAll('option')].map(o => o.textContent);
    expect(options).toContain('Lakeside Credit Union');
    expect(options.at(-1)).toBe('Add another…');
    expect(options.at(-2)).toBe('Other');
  });

  it('falls back to Other when the typed name is left empty', async () => {
    await render();
    await click(button('+ Add account'));
    await setValue(byLabel('Account name'), 'Mystery');
    await setValue(byLabel('Institution'), '__add__');
    await click(button('Add'));
    expect(latest.accounts.at(-1)?.institution).toBe('Other');
  });
});

describe('adding an account from the bottom of the list (#405)', () => {
  it('opens the new-account form and hides itself while the form is open', async () => {
    await render();
    await click(button('+ add account'));
    expect(text()).toContain('New account');
    expect(button('+ add account')).toBeUndefined();
    await click(button('Cancel'));
    expect(button('+ add account')).toBeTruthy();
  });
});
