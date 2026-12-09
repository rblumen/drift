// @vitest-environment jsdom
//
// Stage 3 of #194 restructured the Import "Source" picker from three radio
// buttons into a segmented control in the SOURCE card header. These tests lock
// in that the segmented control still switches the input method (file → Empower
// totals → manual), which drives what the card body renders — the file drop
// zone vs. the per-class totals grid vs. the manual-entry row.
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AccountHoldings, AddHoldings } from './Holdings';
import type { Account, Position } from '../engine/types';

// The two halves the Accounts screen puts together (#355): the ways to add
// holdings, then each account's rows.
function PositionsPanel(props: Parameters<typeof AddHoldings>[0]) {
  return (
    <>
      <AddHoldings {...props} />
      {props.accounts.map(a => (
        <AccountHoldings key={a.id} account={a} positions={props.positions} setPositions={props.setPositions} />
      ))}
    </>
  );
}

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const ACCOUNTS: Account[] = [
  { id: 'a1', name: 'Brokerage', institution: 'Schwab', type: 'TAXABLE' },
];

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function render(positions: Position[] = []): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <PositionsPanel accounts={ACCOUNTS} positions={positions} setPositions={() => {}} />,
    );
  });
}

function segment(label: string): HTMLButtonElement {
  const btn = [...container!.querySelectorAll('button')].find(
    b => b.textContent?.trim() === label,
  );
  if (!btn) throw new Error(`No segment button labelled "${label}"`);
  return btn as HTMLButtonElement;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
});

// React tracks an input's previous value on the DOM node itself, so setting
// `.value` directly and dispatching a plain 'input' event is a no-op from
// React's perspective. Go through the native setter to bypass that tracker,
// matching the standard React-without-testing-library typing shim.
const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
function typeInto(el: HTMLInputElement, value: string) {
  nativeInputValueSetter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('PositionsPanel per-account inline "+ Add position" (issue #222)', () => {
  it('adds a position to the correct account with a fresh lastUpdatedAt stamp, and supports rapid Enter entry', async () => {
    const existing: Position[] = [
      { accountId: 'a1', ticker: 'VTI', marketValue: 1000, lastUpdatedAt: 1 },
    ];
    let positions = existing;
    const setPositions = (p: Position[]) => { positions = p; };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <PositionsPanel accounts={ACCOUNTS} positions={positions} setPositions={setPositions} />,
      );
    });

    // The trigger lives in the account header (issue #222); no entry row / ticker
    // input is shown until it's clicked.
    const toggle = [...container!.querySelectorAll('[role="button"]')].find(b => b.textContent?.trim() === '+ Position');
    expect(toggle).toBeTruthy();
    expect(container!.querySelector('input[aria-label^="Ticker for new position"]')).toBeNull();

    // Expand it.
    await act(async () => { (toggle as HTMLElement)!.click(); });
    const tickerInput = container!.querySelector('input[aria-label^="Ticker for new position"]') as HTMLInputElement;
    const mvInput = container!.querySelector('input[aria-label^="Market value for new position"]') as HTMLInputElement;
    expect(tickerInput).toBeTruthy();
    expect(mvInput).toBeTruthy();

    // Fill and commit via Enter.
    const before = Date.now();
    await act(async () => { typeInto(tickerInput, 'voo'); });
    await act(async () => { typeInto(mvInput, '5000'); });
    await act(async () => {
      mvInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    const added = positions.find(p => p.ticker === 'VOO');
    expect(added).toBeTruthy();
    expect(added!.accountId).toBe('a1');
    expect(added!.marketValue).toBe(5000);
    expect(added!.lastUpdatedAt).toBeGreaterThanOrEqual(before);
    // The original VTI position is untouched.
    expect(positions.find(p => p.ticker === 'VTI')).toBeTruthy();

    // Rapid entry: the row stays open (draft cleared) after Enter — the
    // ticker input is still present and empty, ready for the next position.
    const tickerInputAfter = container!.querySelector('input[aria-label^="Ticker for new position"]') as HTMLInputElement;
    expect(tickerInputAfter).toBeTruthy();
    expect(tickerInputAfter.value).toBe('');
  });

  it.each([[false, 'VOO'], [true, '']])('keeps the draft until the change is applied (applied later: %s)', async (later, draft) => {
    let onApplied: (() => void) | undefined;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<PositionsPanel accounts={ACCOUNTS} positions={[{ accountId: 'a1', ticker: 'VTI', marketValue: 1 }]}
        setPositions={(_p, done) => { onApplied = done; return false; }} />);
    });
    const toggle = [...container!.querySelectorAll('[role="button"]')].find(b => b.textContent?.trim() === '+ Position')! as HTMLElement;
    await act(async () => { toggle.click(); });
    const input = (l: string) => container!.querySelector(`input[aria-label^="${l} for new position"]`) as HTMLInputElement;
    await act(async () => { typeInto(input('Ticker'), 'VOO'); });
    await act(async () => { typeInto(input('Market value'), '5'); });
    await act(async () => { input('Market value').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    if (later) await act(async () => onApplied!());
    expect(input('Ticker').value).toBe(draft);
  });

  it('a row keeps its place in the page through a ticker edit', async () => {
    let positions: Position[] = [{ accountId: 'a1', ticker: 'VTI', marketValue: 1 }, { accountId: 'a1', ticker: 'BND', marketValue: 2 }];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const draw = () => act(async () => {
      root!.render(<PositionsPanel accounts={ACCOUNTS} positions={positions} setPositions={p => { positions = p; }} />);
    });
    await draw();
    const rowOf = (t: string) => [...container!.querySelectorAll('tr')].find(r => r.textContent!.includes(t))!;
    const before = rowOf('VTI');
    const cell = before.querySelectorAll('td')[1].firstElementChild as HTMLElement;
    await act(async () => { cell.click(); });
    const input = before.querySelector('input')!;
    await act(async () => { typeInto(input, 'VOO'); });
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); input.blur(); });
    await draw();
    expect(positions[0].ticker).toBe('VOO');
    expect(rowOf('VOO')).toBe(before);
  });

  it('Escape collapses the inline row without adding anything', async () => {
    const existing: Position[] = [
      { accountId: 'a1', ticker: 'VTI', marketValue: 1000, lastUpdatedAt: 1 },
    ];
    let positions = existing;
    const setPositions = (p: Position[]) => { positions = p; };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <PositionsPanel accounts={ACCOUNTS} positions={positions} setPositions={setPositions} />,
      );
    });

    const toggle = [...container!.querySelectorAll('[role="button"]')].find(b => b.textContent?.trim() === '+ Position')! as HTMLElement;
    await act(async () => { toggle.click(); });
    const tickerInput = container!.querySelector('input[aria-label^="Ticker for new position"]') as HTMLInputElement;
    await act(async () => { typeInto(tickerInput, 'VOO'); });
    await act(async () => {
      tickerInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    expect(container!.querySelector('input[aria-label^="Ticker for new position"]')).toBeNull();
    expect(positions).toBe(existing); // setPositions never called
  });
});

describe('PositionsPanel source segmented control', () => {
  it('defaults to the file method with a drop zone and format select', async () => {
    await render();
    // The file method shows the browse/drop affordance and the format select.
    expect(container!.textContent).toContain('Drop a broker CSV here');
    expect(container!.querySelector('input[type="file"]')).not.toBeNull();
    // The three segments are present with the file one selected.
    expect(segment('Import from file').getAttribute('aria-selected')).toBe('true');
    expect(segment('Class totals').getAttribute('aria-selected')).toBe('false');
    expect(segment('Manual entry').getAttribute('aria-selected')).toBe('false');
  });

  it('switches to the class-totals method when its segment is clicked', async () => {
    await render();
    await act(async () => { segment('Class totals').click(); });
    expect(segment('Class totals').getAttribute('aria-selected')).toBe('true');
    // Class-totals body shows its instructions + Load totals button; the drop zone is gone.
    expect(container!.textContent).toContain('Load totals');
    expect(container!.textContent).not.toContain('Drop a broker CSV here');
  });

  it('switches to the manual-entry method when its segment is clicked', async () => {
    await render();
    await act(async () => { segment('Manual entry').click(); });
    expect(segment('Manual entry').getAttribute('aria-selected')).toBe('true');
    // Manual body shows the ticker/value inputs and an Add button.
    const addBtn = [...container!.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Add');
    expect(addBtn).toBeTruthy();
    expect(container!.textContent).not.toContain('Drop a broker CSV here');
  });
});

// ── CSV import guards (#304) ──────────────────────────────────────────────────
// Synthetic Fidelity-format files: the import flow runs through the real file
// input, format detection, adapter, and confirm path.

const IMPORT_ACCOUNTS: Account[] = [
  { id: 'a1', name: 'Brokerage', institution: 'Fidelity', type: 'TAXABLE' },
  { id: 'a2', name: 'Roth',      institution: 'Fidelity', type: 'ROTH_IRA' },
];
const FID_HEADER = 'Account Number,Account Name,Symbol,Description,Quantity,Last Price,Last Price Change,Current Value,Cost Basis Total';
const fidRow = (num: string, name: string, ticker: string, value: string) =>
  `${num},${name},${ticker},${ticker} FUND,1,$1.00,,"${value}",`;
const fidCsv = (...rows: string[]) => [FID_HEADER, ...rows, '', '"Synthetic disclaimer."'].join('\n');

const EXISTING: Position[] = [
  { accountId: 'a1', ticker: 'VTI', marketValue: 1000 },
  { accountId: 'a1', ticker: 'BND', marketValue: 500 },
  { accountId: 'a2', ticker: 'VXUS', marketValue: 700 },
];

async function renderImport(positions: Position[] = EXISTING) {
  const calls: Position[][] = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      // addAccounts as the app passes it, so the review step can offer a new account.
      <PositionsPanel accounts={IMPORT_ACCOUNTS} positions={positions} setPositions={p => { calls.push(p); }} addAccounts={() => {}} />,
    );
  });
  return calls;
}

async function upload(csv: string) {
  const input = container!.querySelector('input[type="file"]') as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: [new File([csv], 'export.csv', { type: 'text/csv' })], configurable: true });
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
  // FileReader resolves asynchronously; wait for the review step (or the empty-file message).
  for (let i = 0; i < 50 && !/Review import ·|No positions found/.test(container!.textContent ?? ''); i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 5)); });
  }
}

function button(label: string): HTMLButtonElement {
  const btn = [...container!.querySelectorAll('button')].find(b => b.textContent?.trim() === label);
  if (!btn) throw new Error(`No button labelled "${label}"`);
  return btn as HTMLButtonElement;
}

const nativeSelectValueSetter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!;
async function choose(ariaLabel: string, value: string) {
  const sel = container!.querySelector(`select[aria-label="${ariaLabel}"]`) as HTMLSelectElement;
  if (!sel) throw new Error(`No select labelled "${ariaLabel}"`);
  await act(async () => {
    nativeSelectValueSetter.call(sel, value);
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('PositionsPanel import: an empty preview cannot empty an account (#304)', () => {
  it('offers nothing to confirm, and says why, when the file yields no positions', async () => {
    const calls = await renderImport();
    // Detects as Fidelity, but the only row is pending activity.
    await upload(fidCsv(fidRow('Z91', 'Test IRA', '', '$0.00')));
    // No review step opens at all, so there is nothing to confirm (#354).
    expect(container!.textContent).toContain('No positions found in this file');
    expect(container!.textContent).not.toContain('Review import');
    expect([...container!.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Confirm import')).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('says how many rows the import replaces, and which file account it came from', async () => {
    const calls = await renderImport();
    await upload(fidCsv(fidRow('Z91', 'Test IRA', 'FZROX', '$2,000.00')));
    // The file's account is named in the review row; nothing is pre-selected,
    // because no account matches it by name (#354).
    expect(container!.textContent).toContain('Test IRA');
    expect(container!.textContent).toContain('Z91');
    expect(button('Confirm import').disabled).toBe(true);
    await choose('Account for Test IRA', 'a1');
    expect(container!.textContent).toContain('Replaces 2 positions in Brokerage with 1.');
    await act(async () => { button('Confirm import').click(); });
    expect(calls).toHaveLength(1);
    expect(calls[0].filter(p => p.accountId === 'a1').map(p => p.ticker)).toEqual(['FZROX']);
    expect(calls[0].filter(p => p.accountId === 'a2').map(p => p.ticker)).toEqual(['VXUS']);
  });

  it('does not auto-map a file account with no positions, and blocks mapping it by hand', async () => {
    const calls = await renderImport();
    await upload(fidCsv(
      fidRow('Z91', 'Brokerage IRA', '', '$0.00'),        // name matches "Brokerage", but nothing to import
      fidRow('Z92', 'Test Roth', 'FZILX', '$300.00'),
    ));
    const z91 = (container!.querySelector('input[aria-label="Import Brokerage IRA"]') as HTMLInputElement);
    expect(z91.checked).toBe(false);
    expect(container!.querySelector('select[aria-label="Account for Brokerage IRA"]')).toBeNull();
    expect(button('Confirm import').disabled).toBe(false);   // Z92 → Roth by name

    await act(async () => { z91.click(); });
    await choose('Account for Brokerage IRA', 'a1');
    expect(container!.textContent).toContain('Nothing to import from this account. Importing it would empty Brokerage');
    const confirm = button('Confirm import');
    expect(confirm.disabled).toBe(true);
    await act(async () => { confirm.click(); });
    expect(calls).toHaveLength(0);
  });
});

// ── Multi-account mapping: several file accounts into one account (#234) ──────

describe('PositionsPanel multi-account import: file accounts sharing a target are combined (#234)', () => {
  it('keeps every mapped file account\'s positions, summing same-ticker rows', async () => {
    const calls = await renderImport();
    await upload(fidCsv(
      fidRow('Z91', 'Joint One', 'FZROX', '$2,000.00'),
      fidRow('Z91', 'Joint One', 'FXNAX', '$100.00'),
      fidRow('Z92', 'Joint Two', 'FZROX', '$500.00'),
      fidRow('Z92', 'Joint Two', 'FZILX', '$300.00'),
    ));
    await choose('Account for Joint One', 'a1');
    await choose('Account for Joint Two', 'a1');

    // The count per target is shown before confirming.
    expect(container!.textContent).toContain('Replaces 2 positions in Brokerage with 3.');
    // The warning appears as soon as the second account shares the target, and
    // the import waits for the user to say the combination is meant.
    const warning = container!.querySelector('[role="alert"]')!;
    expect(warning.textContent).toContain(
      'Joint One and Joint Two are both mapped to Brokerage. Their holdings will be combined into that one account',
    );
    expect(button('Confirm import').disabled).toBe(true);
    await act(async () => { button('Confirm import').click(); });
    expect(calls).toHaveLength(0);

    const agree = warning.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(agree.checked).toBe(false);
    await act(async () => { agree.click(); });
    expect(button('Confirm import').disabled).toBe(false);
    await act(async () => { button('Confirm import').click(); });
    expect(calls).toHaveLength(1);
    // Before the fix only Joint Two's rows survived.
    const a1 = calls[0].filter(p => p.accountId === 'a1');
    expect(a1.map(p => [p.ticker, p.marketValue])).toEqual([['FZROX', 2500], ['FXNAX', 100], ['FZILX', 300]]);
    expect(calls[0].filter(p => p.accountId === 'a2').map(p => p.ticker)).toEqual(['VXUS']);
  });

  it('shows the count per target account when each file account has its own', async () => {
    await renderImport();
    await upload(fidCsv(
      fidRow('Z91', 'Joint One', 'FZROX', '$2,000.00'),
      fidRow('Z92', 'Joint Two', 'FZILX', '$300.00'),
    ));
    await choose('Account for Joint One', 'a1');
    await choose('Account for Joint Two', 'a2');
    expect(container!.textContent).toContain('Replaces 2 positions in Brokerage with 1.');
    expect(container!.textContent).toContain('Replaces 1 position in Roth with 1.');
    expect(container!.textContent).not.toContain('combined');
    expect(button('Confirm import').disabled).toBe(false);
  });

  it('asks again when the shared mapping changes after agreeing', async () => {
    await renderImport();
    await upload(fidCsv(
      fidRow('Z91', 'Joint One', 'FZROX', '$2,000.00'),
      fidRow('Z92', 'Joint Two', 'FZILX', '$300.00'),
      fidRow('Z93', 'Joint Three', 'FXNAX', '$100.00'),
    ));
    const three = () => (container!.querySelector('input[aria-label="Import Joint Three"]') as HTMLInputElement);
    await choose('Account for Joint One', 'a1');
    await choose('Account for Joint Two', 'a1');
    await act(async () => { three().click(); });   // not importing the third, for now
    const agree = () => container!.querySelector('[role="alert"] input[type="checkbox"]') as HTMLInputElement;
    await act(async () => { agree().click(); });
    expect(button('Confirm import').disabled).toBe(false);

    // A third account joins the same target: a different combination.
    await act(async () => { three().click(); });
    await choose('Account for Joint Three', 'a1');
    expect(container!.textContent).toContain('Joint One, Joint Two and Joint Three are all mapped to Brokerage.');
    expect(agree().checked).toBe(false);
    expect(button('Confirm import').disabled).toBe(true);

    // Separating them removes the warning and the block.
    await choose('Account for Joint Two', 'a2');
    await act(async () => { three().click(); });
    expect(container!.querySelector('[role="alert"]')).toBeNull();
    expect(button('Confirm import').disabled).toBe(false);
  });

  it('auto-matches only unambiguous, unshared name matches', async () => {
    await renderImport();
    await upload(fidCsv(
      fidRow('Z91', 'Brokerage One', 'FZROX', '$2,000.00'),   // both name-match "Brokerage"
      fidRow('Z92', 'Brokerage Two', 'FZILX', '$300.00'),
      fidRow('Z93', 'Brokerage Roth', 'FXNAX', '$100.00'),    // name-matches two accounts
    ));
    const value = (name: string) =>
      (container!.querySelector(`select[aria-label="Account for ${name}"]`) as HTMLSelectElement).value;
    // Ticked for import, with the account left for the user to choose.
    expect(value('Brokerage One')).toBe('__choose__');
    expect(value('Brokerage Two')).toBe('__choose__');
    expect(value('Brokerage Roth')).toBe('__choose__');
    expect(container!.textContent).toContain('Choose the account these positions go into.');
    expect(button('Confirm import').disabled).toBe(true);
  });
});

// ── Import review step creates accounts (issue #354) ─────────────────────────
describe('PositionsPanel import review step (issue #354)', () => {
  const fixture = (name: string) => readFileSync(resolve(__dirname, '../data/fixtures', name), 'utf8');

  async function mount(props: Partial<Parameters<typeof PositionsPanel>[0]>) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<PositionsPanel accounts={[]} positions={[]} setPositions={() => {}} {...props} />);
    });
  }

  async function loadFile(name: string) {
    const input = container!.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, 'files', { configurable: true, value: [new File([fixture(name)], name, { type: 'text/csv' })] });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    for (let i = 0; i < 50 && !container!.textContent!.includes('Review import'); i++) {
      await act(async () => { await new Promise(r => setTimeout(r, 10)); });
    }
  }

  const selects = (prefix: string) =>
    [...container!.querySelectorAll(`select[aria-label^="${prefix}"]`)] as HTMLSelectElement[];
  const confirmBtn = () =>
    [...container!.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Confirm import') as HTMLButtonElement;
  function choose(el: HTMLSelectElement, value: string) {
    el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  const ticks = () => [...container!.querySelectorAll('input[aria-label^="Import "]')] as HTMLInputElement[];

  it('without a way to create accounts, an empty portfolio still asks for one first', async () => {
    await mount({});
    expect(container!.textContent).toContain('Add at least one account');
    expect(container!.querySelector('input[type="file"]')).toBeNull();
  });

  it('from an empty portfolio, a multi-account file creates its accounts and their positions in one pass', async () => {
    let created: Account[] = [];
    let saved: Position[] = [];
    await mount({ addAccounts: a => { created = a; }, setPositions: p => { saved = p; } });
    expect(container!.textContent).not.toContain('Add at least one account');

    await loadFile('fidelity-multi-sample.csv');
    // Both default to "create", with the type suggested from the file's name.
    // Both are ticked as new accounts; with no accounts yet there is no destination to pick.
    expect(ticks().map(t => t.checked)).toEqual([true, true]);
    expect(selects('Account for ')).toEqual([]);
    expect([...container!.querySelectorAll('th')].map(h => h.textContent))
      .toEqual(['Import', 'Account in file', 'Account name', 'Account type']);
    expect(selects('New account type').map(s => s.value)).toEqual(['TRADITIONAL_IRA', 'ROTH_IRA']);

    await act(async () => { confirmBtn().click(); });
    expect(created.map(a => [a.name, a.institution, a.type])).toEqual([
      ['Fidelity Traditional IRA', 'Fidelity', 'TRADITIONAL_IRA'],
      ['Fidelity Roth IRA', 'Fidelity', 'ROTH_IRA'],
    ]);
    expect(saved.length).toBeGreaterThan(0);
    expect(new Set(saved.map(p => p.accountId))).toEqual(new Set(created.map(a => a.id)));
    expect(saved.every(p => typeof p.lastUpdatedAt === 'number')).toBe(true);
    // The review step closes once the import is applied.
    expect(container!.textContent).not.toContain('Review import');
  });

  it('never saves an account type the user has not seen: no suggestion blocks confirm', async () => {
    let created: Account[] = [];
    await mount({ addAccounts: a => { created = a; } });
    await loadFile('vanguard-multi-sample.csv');   // accounts appear by number only
    const types = selects('New account type');
    expect(types.length).toBeGreaterThan(1);
    expect(types.every(s => s.value === '')).toBe(true);
    expect(confirmBtn().disabled).toBe(true);

    // Skip all but the first, and give it a type: confirm opens up.
    for (const t of ticks().slice(1)) await act(async () => { t.click(); });
    await act(async () => { choose(selects('New account type')[0], 'TAXABLE'); });
    expect(confirmBtn().disabled).toBe(false);
    await act(async () => { confirmBtn().click(); });
    expect(created.map(a => a.type)).toEqual(['TAXABLE']);
    expect(created[0].institution).toBe('Vanguard');
  });

  it('a single-account file defaults to the one existing account at that institution, creating nothing', async () => {
    let created: Account[] | null = null;
    let saved: Position[] = [];
    const before: Position[] = [{ accountId: 'a1', ticker: 'OLD', marketValue: 5 }];
    await mount({ accounts: ACCOUNTS, positions: before, addAccounts: a => { created = a; }, setPositions: p => { saved = p; } });
    await loadFile('schwab-sample.csv');
    expect(selects('Account for ').map(s => s.value)).toEqual(['a1']);
    expect(container!.textContent).toMatch(/Replaces 1 position in Brokerage with \d+\./);

    await act(async () => { confirmBtn().click(); });
    expect(created).toBeNull();
    expect(saved.length).toBeGreaterThan(0);
    expect(saved.every(p => p.accountId === 'a1')).toBe(true);
    expect(saved.some(p => p.ticker === 'OLD')).toBe(false);
  });

  it('creates the accounts only when the save is accepted, from the drafts as they are then', async () => {
    const created: Account[] = [];
    let accept: (() => void) | undefined;
    await mount({
      addAccounts: (a: Account[]) => { created.push(...a); },
      // A question is open: nothing is applied until `onApplied` is called.
      setPositions: (_p: Position[], onApplied?: () => void) => { accept = onApplied; return false; },
    });
    await loadFile('etrade-sample.csv');
    await act(async () => { choose(selects('New account type')[0], 'TAXABLE'); });
    await act(async () => { confirmBtn().click(); });
    // Declined (never accepted): no account was left behind.
    expect(created).toEqual([]);

    // The user changes the type and confirms again; this time it is accepted.
    await act(async () => { choose(selects('New account type')[0], 'ROTH_IRA'); });
    await act(async () => { confirmBtn().click(); });
    await act(async () => { accept!(); });
    expect(created.map(a => a.type)).toEqual(['ROTH_IRA']);
    expect(container!.textContent).not.toContain('Review import');
  });

  // PR 381 review: defaults that could duplicate or overwrite an account in one click.
  it('does not default to a new account when the institution already has accounts', async () => {
    await mount({ accounts: IMPORT_ACCOUNTS, addAccounts: () => {} });
    await upload(fidCsv(fidRow('Z1', 'ROTH IRA', 'VTI', '$100.00'), fidRow('Z2', 'Individual - TOD', 'BND', '$50.00')));
    // "ROTH IRA" contains the existing "Roth"; "Individual - TOD" matches nothing
    // and may be the existing Brokerage under the broker's name: the user chooses.
    expect(selects('Account for ').map(s => s.value)).toEqual(['a2', '__choose__']);
    expect(container!.textContent).not.toContain('Creates new account');
  });

  it('re-importing a file finds the accounts it created, even when one name contains another', async () => {
    const made: Account[] = [
      { id: 'c1', name: 'Roth Contributory IRA', institution: 'Fidelity', type: 'ROTH_IRA' },
      { id: 'c2', name: 'Contributory', institution: 'Fidelity', type: 'TRADITIONAL_IRA' },
    ];
    await mount({ accounts: made, addAccounts: () => {} });
    await upload(fidCsv(fidRow('Z1', 'Roth Contributory IRA', 'VTI', '$100.00'), fidRow('Z2', 'Contributory', 'BND', '$50.00')));
    expect(selects('Account for ').map(s => s.value)).toEqual(['c1', 'c2']);
    expect(confirmBtn().disabled).toBe(false);
  });

  it('says so in the summary when confirming will create an account', async () => {
    await mount({ accounts: IMPORT_ACCOUNTS, addAccounts: () => {} });
    await upload(fidCsv(fidRow('Z1', 'ROTH IRA', 'VTI', '$100.00'), fidRow('Z2', 'Individual - TOD', 'BND', '$50.00')));
    await act(async () => { choose(selects('Account for ')[1], '__new__'); });
    expect(container!.textContent).toContain('Creates new account Individual - TOD with 1 position.');
  });

  it('does not pre-select the only account at the institution when the file names another kind of account', async () => {
    const roth: Account[] = [{ id: 'r1', name: 'My Roth', institution: 'Fidelity', type: 'ROTH_IRA' }];
    await mount({ accounts: roth, addAccounts: () => {} });
    await upload(fidCsv(fidRow('Z1', 'Individual Brokerage', 'VTI', '$100.00')));
    expect(selects('Account for ').map(s => s.value)).toEqual(['__choose__']);
    expect(confirmBtn().disabled).toBe(true);
  });

  it('blocks a new account that takes the name of an existing or another new account', async () => {
    await mount({ accounts: [{ id: 's1', name: 'Joint', institution: 'Schwab', type: 'TAXABLE' }], addAccounts: () => {} });
    await upload(fidCsv(fidRow('Z1', 'JOINT', 'VTI', '$100.00'), fidRow('Z2', 'Old 401k', 'BND', '$50.00')));
    // "JOINT" name-matches the Schwab account; make it a new Fidelity account instead.
    await act(async () => { choose(selects('Account for ')[0], '__new__'); });
    expect(container!.textContent).toContain('Another account is already called JOINT');
    expect(confirmBtn().disabled).toBe(true);

    const name = container!.querySelector('input[aria-label="New account name for JOINT"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(name, 'Fidelity Joint');
      name.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container!.textContent).not.toContain('Another account is already called');
    expect(confirmBtn().disabled).toBe(false);
  });
});
