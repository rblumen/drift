// @vitest-environment jsdom
// The Drift alerts settings and the History card (spec §5.13, §5.14). Synthetic data only.
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Alert, HistoryDay } from '../../sync/alertsApi';
import type { AlertsState } from '../../sync/useAlerts';
import { mount } from '../../testkit/render';

const history = vi.hoisted(() => ({ fetchHistory: vi.fn() }));
vi.mock('../../sync/supabaseClient', () => ({ getSupabase: async () => ({}) }));
vi.mock('../../sync/alertsApi', async orig => ({ ...(await orig<typeof import('../../sync/alertsApi')>()), fetchHistory: history.fetchHistory }));

import { AlertsSettings, DaysField, DEFAULT_ALERT, statusText } from './AlertsSettings';
import { HistoryCard } from './HistoryCard';

const P1 = 'c0000000-0000-4000-8000-000000000001';
const alert = (over: Partial<Alert> = {}): Alert => ({
  id: 'a1', portfolioId: P1, ...DEFAULT_ALERT, lastRunAt: null, lastNotifiedAt: null, lastResult: null, episodes: [], ...over,
});
const state = (over: Partial<AlertsState> = {}): AlertsState => ({
  available: true, alert: null, busy: false, error: null, errorRef: null,
  save: vi.fn(async () => true), remove: vi.fn(async () => true), ...over,
});
const click = async (el: Element | null | undefined) => { await act(async () => { (el as HTMLElement).click(); }); };
const button = (root: Element, text: string) => [...root.querySelectorAll('button')].find(b => b.textContent?.includes(text));

describe('AlertsSettings', () => {
  it('is off by default; turning it on saves the default settings', async () => {
    const s = state();
    const el = await mount(<AlertsSettings alerts={s} />);
    const sw = el.querySelector('[role="switch"]')!;
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(el.querySelector('select')).toBeNull();
    await click(sw);
    expect(s.save).toHaveBeenCalledWith(DEFAULT_ALERT);
    expect(DEFAULT_ALERT).toMatchObject({ schedule: 'weekly', day: 1, rule: 'persistence', windowDays: 5, minDays: 3 });
  });

  it('says what is emailed and where', async () => {
    const el = await mount(<AlertsSettings alerts={state()} />);
    expect(el.textContent).toContain('sign-in address');
    expect(el.textContent).toContain('no holdings');
  });

  it('pauses with the switch and keeps the settings', async () => {
    const s = state({ alert: alert({ schedule: 'weekly', day: 3 }) });
    const el = await mount(<AlertsSettings alerts={s} />);
    await click(el.querySelector('[role="switch"]'));
    expect(s.save).toHaveBeenCalledWith({ ...DEFAULT_ALERT, schedule: 'weekly', day: 3, enabled: false });
  });

  it('saves edited settings, and only when something changed', async () => {
    const s = state({ alert: alert() });
    const el = await mount(<AlertsSettings alerts={s} />);
    const save = button(el, 'Save changes')!;
    expect(save.disabled).toBe(true);
    const schedule = el.querySelector<HTMLSelectElement>('#alert-schedule')!;
    await act(async () => {
      schedule.value = 'monthly';
      schedule.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(el.querySelector('[aria-label="Day of the month"]')).not.toBeNull();
    expect(save.disabled).toBe(false);
    await click(save);
    expect(s.save).toHaveBeenCalledWith({ ...DEFAULT_ALERT, schedule: 'monthly', day: 1 });
  });

  it('deletes the alert', async () => {
    const s = state({ alert: alert() });
    const el = await mount(<AlertsSettings alerts={s} />);
    await click(button(el, 'Delete alert'));
    expect(s.remove).toHaveBeenCalled();
  });

  it('shows a plain message when a save fails', async () => {
    const el = await mount(<AlertsSettings alerts={state({ alert: alert(), error: 'db_unavailable' })} />);
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("didn't save");
  });

  it('statusText describes the last check', () => {
    expect(statusText(alert({ enabled: false }))).toContain('Paused');
    expect(statusText(alert())).toContain('first check');
    expect(statusText(alert({ lastRunAt: '2026-12-09T22:01:00Z', lastResult: 'in_band' }))).toBe('Last check Dec 9, 2026: every class within its band.');
    expect(statusText(alert({
      lastRunAt: '2026-12-09T22:01:00Z', lastResult: 'drift',
      episodes: [
        { assetClass: 'US_LARGE_CAP', direction: 'over', since: '2026-12-07', emailed: true, closedOn: null },
        { assetClass: 'FIXED_INCOME', direction: 'under', since: '2026-12-01', emailed: true, closedOn: '2026-12-04' },
      ],
    }))).toBe('Last check Dec 9, 2026: drifting: US Large Cap (over).');
    expect(statusText(alert({ lastRunAt: '2026-12-09T22:01:00Z', lastResult: 'waiting' }))).toContain('not enough to count');
    expect(statusText(alert({ lastRunAt: '2026-12-09T22:01:00Z', lastResult: 'error' }))).toContain("couldn't run");
  });
});

// Types into a React-controlled input the way a browser does.
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

describe('DaysField', () => {
  it('lets the field be cleared and retyped without jumping to another number', async () => {
    const onChange = vi.fn();
    const el = await mount(<DaysField label="Days" value={5} min={1} max={5} onChange={onChange} />);
    const input = el.querySelector('input')!;
    await act(async () => { input.focus(); });
    await type(input, '');
    expect(input.value).toBe('');
    expect(onChange).not.toHaveBeenCalled();
    await type(input, '3');
    expect(input.value).toBe('3');
    expect(onChange).toHaveBeenLastCalledWith(3);
  });

  it('passes on only in-range values while typing, and settles into range on leaving', async () => {
    const onChange = vi.fn();
    const el = await mount(<DaysField label="Days" value={5} min={1} max={5} onChange={onChange} />);
    const input = el.querySelector('input')!;
    await act(async () => { input.focus(); });
    await type(input, '13');
    expect(input.value).toBe('13');
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => { input.blur(); });
    expect(input.value).toBe('5');

    await act(async () => { input.focus(); });
    await type(input, '');
    await act(async () => { input.blur(); });
    expect(input.value).toBe('5'); // empty goes back to the last value
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('HistoryCard', () => {
  const day = (date: string, drift: number): HistoryDay => ({
    date, inBand: Math.abs(drift) <= 0.05,
    classes: { US_LARGE_CAP: { weight: 0.6 + drift, target: 0.6, tolerance: 0.05, drift, state: drift > 0.05 ? 'over' : 'in' } },
  });
  beforeEach(() => { history.fetchHistory.mockReset(); });

  it('draws a panel per class, marks alert days, and reloads when the range changes', async () => {
    history.fetchHistory.mockResolvedValue([day('2026-12-07', 0.01), day('2026-12-08', 0.08), day('2026-12-09', 0.07)]);
    const el = await mount(<HistoryCard portfolioId={P1} alert={alert({
      episodes: [{ assetClass: 'US_LARGE_CAP', direction: 'over', since: '2026-12-08', emailed: true, closedOn: null }],
    })} />);
    await act(async () => {});
    expect(history.fetchHistory).toHaveBeenCalledTimes(1);
    expect(history.fetchHistory.mock.calls[0][1]).toBe(P1);
    expect(history.fetchHistory.mock.calls[0][2]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const panel = el.querySelector('[data-history-class="US_LARGE_CAP"]')!;
    expect(panel.textContent).toContain('+7.0pp');
    expect(panel.textContent).toContain('outside band');
    expect(panel.querySelector('[data-alert-opened="2026-12-08"]')).not.toBeNull();
    expect(panel.querySelector('svg')?.getAttribute('aria-label')).toContain('US Large Cap');
    expect([...panel.querySelectorAll('[data-y-tick]')].map(t => t.textContent)).toEqual(['+9pp', '0', '−9pp']);
    expect([...panel.querySelectorAll('[data-x-tick]')].map(t => t.textContent)).toEqual(['Dec 7', 'Dec 9']);

    await click(button(el, 'All'));
    expect(history.fetchHistory).toHaveBeenLastCalledWith(expect.anything(), P1, null);

    await click(button(el, 'Table'));
    expect(el.querySelector('table')?.textContent).toContain('Dec 8, 2026');
    expect(el.querySelector('table')?.textContent).toContain('+8.0pp *');
  });

  it('says so when there is no history yet, or it cannot load', async () => {
    history.fetchHistory.mockResolvedValue([]);
    const el = await mount(<HistoryCard portfolioId={P1} alert={null} />);
    await act(async () => {});
    expect(el.textContent).toContain('No history in this range yet');
    history.fetchHistory.mockRejectedValue(new Error('x'));
    await click(button(el, '30 days'));
    expect(el.textContent).toContain("couldn't be loaded");
  });
});
