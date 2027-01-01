// @vitest-environment jsdom
//
// Report a problem (spec §5.9). Synthetic values only; network and files are fakes.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AppState } from '../../ingest/schema';
import { SyncApiError } from '../../sync/api';
import { ReportProblemDialog, reportDeps } from './ReportProblemDialog';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const state = {
  version: 1,
  accounts: [{ id: 'acct-1234', name: 'Alex IRA', institution: 'Brokerage A', type: 'ROTH_IRA' }],
  positions: [{ accountId: 'acct-1234', ticker: 'TEST1', marketValue: 100 }],
  people: [],
} as unknown as AppState;

let root: Root;
let container: HTMLDivElement;
const submit = vi.fn(async () => 7);
const download = vi.fn();
const syncRuns = vi.fn(async () => [{ id: 3, trigger: 'manual', status: 'error', errorCode: 'snaptrade_unavailable', startedAt: null, finishedAt: null, accountsTotal: 1, accountsSynced: 0 }]);

const flush = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)); });
const button = (name: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === name) as HTMLButtonElement | undefined;
const describeIt = async (text: string) => {
  const ta = document.querySelector('textarea')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  await act(async () => { setter.call(ta, text); ta.dispatchEvent(new Event('input', { bubbles: true })); });
};

async function render(userId: string | null) {
  await act(async () => {
    root.render(<ReportProblemDialog open onClose={() => {}} userId={userId} tab="results" portfolio={() => state} />);
  });
  await flush();
}

beforeEach(() => {
  submit.mockClear(); download.mockClear(); syncRuns.mockClear();
  Object.assign(reportDeps, { submit, download, syncRuns });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  document.body.innerHTML = '';
});

describe('ReportProblemDialog', () => {
  it('guest mode sends nothing: it downloads the report', async () => {
    await render(null);
    expect(syncRuns).not.toHaveBeenCalled();
    expect(button('Send report')).toBeUndefined();
    await describeIt('The numbers look off');
    await act(async () => { button('Download report')!.click(); });
    expect(submit).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledTimes(1);
    const [, text] = download.mock.calls[0] as unknown as [string, string];
    expect(JSON.parse(text)).toMatchObject({ description: 'The numbers look off', snapshot: null });
    expect(document.body.textContent).toMatch(/Guest mode sends nothing/);
  });

  it('signed in: shows sync runs in the preview, and the snapshot only when ticked', async () => {
    await render('u1');
    expect(syncRuns).toHaveBeenCalledWith('u1');
    const pre = () => document.querySelector('pre')!.textContent!;
    expect(pre()).toMatch(/snaptrade_unavailable/);
    expect(pre()).toMatch(/"snapshot": "not included"/);
    const box = document.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(box.checked).toBe(false);
    await act(async () => { box.click(); });
    expect(pre()).toMatch(/1 accounts and 1 positions, names replaced/);
    expect(pre()).not.toMatch(/Alex/);

    await describeIt('Sync fails');
    await act(async () => { button('Send report')!.click(); });
    await flush();
    const body = (submit.mock.calls[0] as unknown as [{ snapshot: AppState; description: string }])[0];
    expect(body.description).toBe('Sync fails');
    expect(body.snapshot.accounts[0].name).toBe('Account 1');
    expect(document.body.textContent).toMatch(/Your report is #7/);
  });

  it('a failed send says so, with the error ref', async () => {
    submit.mockRejectedValueOnce(new SyncApiError('db_unavailable', true, 'AB12CD34'));
    await render('u1');
    await describeIt('x');
    await act(async () => { button('Send report')!.click(); });
    await flush();
    expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/wasn't sent.*Error ref AB12CD34/);
  });

  it('needs a description', async () => {
    await render('u1');
    expect(button('Send report')!.disabled).toBe(true);
  });
});
