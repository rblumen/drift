// @vitest-environment jsdom
//
// #333 — the free-cash and additional-withdrawal inputs follow their stored
// values when those change from outside the panel (Load sample, Reset, Load
// file, a sync), and per-account new cash is formatted with fmtUsd.
import { describe, it, expect, afterEach } from 'vitest';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AccountsPanel } from './AccountsPanel';
import type { Account } from '../engine/types';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let setOutside: { freeCash: (v: number) => void; withdrawal: (v: number) => void } | null = null;

function Harness({ accounts }: { accounts: Account[] }) {
  const [freeCash, setFreeCash] = useState(0);
  const [plannedWithdrawal, setPlannedWithdrawal] = useState(0);
  setOutside = { freeCash: setFreeCash, withdrawal: setPlannedWithdrawal };
  return (
    <AccountsPanel
      accounts={accounts} setAccounts={() => {}}
      people={[]} setPeople={() => {}}
      onDeleteAccount={() => {}}
      freeCash={freeCash} setFreeCash={setFreeCash}
      plannedWithdrawal={plannedWithdrawal} setPlannedWithdrawal={setPlannedWithdrawal}
      onLoadSample={() => {}}
    />
  );
}

async function render(accounts: Account[] = [{ id: 'a1', name: 'Brokerage', institution: 'Schwab', type: 'TAXABLE' }]) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<Harness accounts={accounts} />); });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
});

const input = (label: string) => container!.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
const FREE_CASH = 'Planned deposits (dollars)';
const WITHDRAWAL = 'Additional withdrawal (dollars)';
const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;

async function type(el: HTMLInputElement, text: string) {
  await act(async () => {
    setValue.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('AccountsPanel cash inputs (#333)', () => {
  it('shows a free-cash amount set from outside the panel (Load, Reset, sync)', async () => {
    await render();
    expect(input(FREE_CASH).value).toBe('');
    await act(async () => { setOutside!.freeCash(5000); });
    expect(input(FREE_CASH).value).toBe('5000');
    expect(container!.textContent).toContain('$5,000 deployed');
    await act(async () => { setOutside!.freeCash(0); });
    expect(input(FREE_CASH).value).toBe('');
  });

  it('shows a withdrawal amount set from outside the panel', async () => {
    await render();
    await act(async () => { setOutside!.withdrawal(12_000); });
    expect(input(WITHDRAWAL).value).toBe('12000');
  });

  it('keeps what the user is typing', async () => {
    await render();
    // "12.50" stores 12.5; the text must stay as typed, not snap to "12.5".
    await type(input(FREE_CASH), '12.50');
    expect(input(FREE_CASH).value).toBe('12.50');
    await type(input(FREE_CASH), '012');
    expect(input(FREE_CASH).value).toBe('012');
  });

  it('formats per-account new cash with fmtUsd', async () => {
    await render([
      { id: 'a1', name: 'Brokerage', institution: 'Schwab', type: 'TAXABLE', newCash: 1234.5 },
      { id: 'a2', name: 'Roth', institution: 'Schwab', type: 'ROTH_IRA', newCash: -500 },
    ]);
    const text = container!.textContent!;
    expect(text).toContain('$1,235');
    expect(text).not.toContain('$1,234.5');
    expect(text).toContain('-$500');
    expect(text).not.toContain('$-500');
  });
});
