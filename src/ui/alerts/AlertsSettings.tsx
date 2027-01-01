// src/ui/alerts/AlertsSettings.tsx — the Drift alerts settings (spec §5.13), shown
// in a dialog opened from the account menu. Signed-in mode only, and only
// where the server says alerts are available. Off until the user turns it on.
// The alert uses the portfolio's own bands.

import { useEffect, useState } from 'react';
import type { AlertRule, AlertSchedule } from '../../alerts/types';
import type { Alert, AlertSettingsInput } from '../../sync/alertsApi';
import type { AlertsState } from '../../sync/useAlerts';
import { btnDestructiveQuiet, btnPrimaryCompact } from '../buttons';
import { AC_LABEL } from '../fmt';
import { fmtDay } from './historyGeometry';

export const DEFAULT_ALERT: AlertSettingsInput = {
  // Weekly, on Monday: look on a schedule, act only when drift has lasted.
  enabled: true, schedule: 'weekly', day: 1, rule: 'persistence', windowDays: 5, minDays: 3,
};

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
const RULE_HELP: Record<AlertRule, string> = {
  instant: 'Any day a class closes outside its band.',
  persistence: 'A class is outside its band on several of the last few days. Ignores a one-day swing.',
  average: 'A class averages outside its band over the last few days.',
};
const ERRORS: Record<string, string> = {
  forbidden: "You can't set an alert for this portfolio.",
  mfa_required: 'Finish signing in with your second step, then try again.',
  rate_limited: 'Too many changes. Wait a few minutes and try again.',
  network: "Couldn't reach Drift. Check your connection and try again.",
};

/** What the last daily check found, in words. */
export function statusText(alert: Alert): string {
  if (!alert.enabled) return 'Paused. No checks run and no email is sent.';
  if (alert.lastRunAt === null) return 'On. The first check runs after the next market close (US Eastern).';
  const day = fmtDay(alert.lastRunAt.slice(0, 10));
  const open = alert.episodes.filter(e => e.closedOn === null);
  if (alert.lastResult === 'error') return `Last check ${day}: it couldn't run.`;
  if (open.length === 0) {
    return alert.lastResult === 'waiting'
      ? `Last check ${day}: not enough to count as drift yet.`
      : `Last check ${day}: every class within its band.`;
  }
  const names = open.map(e => `${AC_LABEL[e.assetClass] ?? e.assetClass} (${e.direction})`).join(', ');
  return `Last check ${day}: drifting: ${names}.`;
}

const settingsOf = (a: Alert | null): AlertSettingsInput => (a === null ? DEFAULT_ALERT : {
  enabled: a.enabled, schedule: a.schedule, day: a.day, rule: a.rule, windowDays: a.windowDays, minDays: a.minDays,
});

const same = (a: AlertSettingsInput, b: AlertSettingsInput) =>
  a.enabled === b.enabled && a.schedule === b.schedule && a.day === b.day && a.rule === b.rule
  && a.windowDays === b.windowDays && a.minDays === b.minDays;

const field = 'border border-line rounded px-2 py-1.5 text-sm bg-white';
const lab = 'block text-xs text-gray-500 mb-1';

/** A whole number between `min` and `max` that can be typed freely. The text is
 *  kept as typed (empty, or briefly out of range while typing "13"), and only an
 *  in-range value is passed on. Leaving the field settles it into range.
 *  Clamping on every keystroke turned "clear, type 3" into 1, then 13, then 5. */
export function DaysField({ value, min, max, label, onChange }: {
  value: number; min: number; max: number; label: string; onChange: (n: number) => void;
}) {
  const [text, setText] = useState(String(value));
  const [editing, setEditing] = useState(false);
  const shown = editing ? text : String(value);
  const settle = () => {
    const n = Math.round(Number(text));
    const v = text.trim() === '' || !Number.isFinite(n) ? value : Math.max(min, Math.min(max, n));
    setEditing(false);
    setText(String(v));
    if (v !== value) onChange(v);
  };
  return (
    <input type="number" inputMode="numeric" min={min} max={max} aria-label={label}
      className={`${field} w-16 text-right`} value={shown}
      onFocus={() => { setText(String(value)); setEditing(true); }}
      onChange={e => {
        setEditing(true);
        setText(e.target.value);
        const n = Number(e.target.value);
        if (e.target.value.trim() !== '' && Number.isInteger(n) && n >= min && n <= max) onChange(n);
      }}
      onBlur={settle}
      onKeyDown={e => { if (e.key === 'Enter') settle(); }} />
  );
}

export function AlertsSettings({ alerts }: { alerts: AlertsState }) {
  const { alert, busy, error } = alerts;
  const [draft, setDraft] = useState<AlertSettingsInput>(() => settingsOf(alert));
  useEffect(() => { setDraft(settingsOf(alert)); }, [alert]);

  const on = alert !== null && alert.enabled;
  const set = (patch: Partial<AlertSettingsInput>) => setDraft(d => {
    const next = { ...d, ...patch };
    if (patch.schedule) next.day = patch.schedule === 'daily' ? null : 1;
    next.windowDays = Math.max(1, Math.min(60, Math.round(next.windowDays) || 1));
    next.minDays = Math.max(1, Math.min(next.windowDays, Math.round(next.minDays) || 1));
    return next;
  });
  const toggle = () => { void alerts.save({ ...(alert === null ? DEFAULT_ALERT : settingsOf(alert)), enabled: !on }); };
  const dirty = alert !== null && !same(draft, settingsOf(alert));
  const windowed = draft.rule !== 'instant';

  return (
      <div className="flex flex-col gap-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="text-sm text-gray-700">Email me when this portfolio drifts</div>
            <p className="text-xs text-gray-400 mt-0.5 max-w-md">
              After each market close Drift syncs your linked accounts and checks every asset class against this
              portfolio's bands (Strategy, Rebalance bands). The email goes to your sign-in address and says only that something drifted: no holdings,
              amounts or tickers. One email per drift, not one a day.
            </p>
          </div>
          <button
            type="button" role="switch" aria-checked={on} aria-label="Drift alerts" disabled={busy} onClick={toggle}
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${on ? 'bg-brand-600' : 'bg-gray-300'}`}
          >
            <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${on ? 'translate-x-6' : 'translate-x-1'}`} />
          </button>
        </div>

        {alert !== null && (
          <>
            <p className="text-[13px] text-ink" data-alert-status>{statusText(alert)}</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 max-w-2xl pl-4 border-l-2 border-brand-100">
              <div>
                <label className={lab} htmlFor="alert-schedule">Email me</label>
                <div className="flex flex-wrap items-center gap-2">
                  <select id="alert-schedule" className={field} value={draft.schedule}
                    onChange={e => set({ schedule: e.target.value as AlertSchedule })}>
                    <option value="daily">The day it happens</option>
                    <option value="weekly">Once a week</option>
                    <option value="monthly">Once a month</option>
                  </select>
                  {draft.schedule === 'weekly' && (
                    <select aria-label="Day of the week" className={field} value={draft.day ?? 1}
                      onChange={e => set({ day: Number(e.target.value) })}>
                      {WEEKDAYS.map((d, i) => <option key={d} value={i + 1}>{d}</option>)}
                    </select>
                  )}
                  {draft.schedule === 'monthly' && (
                    <select aria-label="Day of the month" className={field} value={draft.day ?? 1}
                      onChange={e => set({ day: Number(e.target.value) })}>
                      {Array.from({ length: 28 }, (_, i) => <option key={i + 1} value={i + 1}>Day {i + 1}</option>)}
                    </select>
                  )}
                </div>
                <p className="text-xs text-gray-400 mt-1">
                  {draft.schedule === 'daily' ? 'Checked every trading day.' : 'Still checked every trading day; the email waits for your day, or the next trading day if the market is closed.'}
                </p>
              </div>
              <div>
                <label className={lab} htmlFor="alert-rule">Counts as drift when</label>
                <select id="alert-rule" className={field} value={draft.rule} onChange={e => set({ rule: e.target.value as AlertRule })}>
                  <option value="persistence">Outside the band for several days</option>
                  <option value="average">The average is outside the band</option>
                  <option value="instant">Outside the band on any day</option>
                </select>
                <p className="text-xs text-gray-400 mt-1">{RULE_HELP[draft.rule]}</p>
                {windowed && (
                  <div className="flex flex-wrap items-center gap-2 mt-2 text-sm text-gray-700">
                    {draft.rule === 'persistence' && (
                      <>
                        <DaysField label="Days outside the band" min={1} max={draft.windowDays}
                          value={draft.minDays} onChange={n => set({ minDays: n })} />
                        <span>of the last</span>
                      </>
                    )}
                    {draft.rule === 'average' && <span>Over the last</span>}
                    <DaysField label="Days looked at" min={1} max={60}
                      value={draft.windowDays} onChange={n => set({ windowDays: n })} />
                    <span>trading days</span>
                  </div>
                )}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className={btnPrimaryCompact} disabled={!dirty || busy}
                onClick={() => { void alerts.save({ ...draft, enabled: alert.enabled }); }}>Save changes</button>
              <button type="button" className={btnDestructiveQuiet} disabled={busy}
                onClick={() => { void alerts.remove(); }}>Delete alert</button>
              <span className="text-xs text-gray-400">Deleting also forgets which drifts were already emailed.</span>
            </div>
          </>
        )}
        {error && (
          <p role="alert" className="text-[13px] text-danger">
            {ERRORS[error] ?? "That didn't save. Try again in a minute."}
            {alerts.errorRef && <> Error ref <span className="font-mono">{alerts.errorRef}</span>.</>}
          </p>
        )}
      </div>
  );
}
