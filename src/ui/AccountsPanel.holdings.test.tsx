// @vitest-environment jsdom
//
// The Accounts screen also holds each account's positions and every way to add
// them (issues #355, #378): one screen instead of Accounts then Positions.
import { describe, it, expect } from 'vitest';
import { act, useState, type ReactNode } from 'react';
import { AccountsPanel } from './AccountsPanel';
import type { Account, Position } from '../engine/types';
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
    await click(button('Hide add holdings'));
    expect(sourceTabs()).toHaveLength(0);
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
