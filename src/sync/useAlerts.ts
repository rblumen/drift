// src/sync/useAlerts.ts — the signed-in portfolio's drift alert (spec §5.13).
// Does nothing for guests, in demo mode, or before the portfolio is found.
// Where the server says alerts aren't available (anyone but the alpha's owner),
// `available` stays false and the app shows no Alerts or History.

import { useCallback, useEffect, useRef, useState } from 'react';
import { toSyncError } from './api';
import { deleteAlert, listAlerts, saveAlert, type Alert, type AlertSettingsInput } from './alertsApi';
import { getSupabase } from './supabaseClient';

export interface AlertsState {
  /** False until the server has said this user may use alerts. */
  available: boolean;
  /** This portfolio's alert, or null when there isn't one. */
  alert: Alert | null;
  busy: boolean;
  /** A fixed error code from the last failed action, or null. */
  error: string | null;
  /** The error reference (§5.9) for that failure, when the server answered. */
  errorRef: string | null;
  save: (input: AlertSettingsInput) => Promise<boolean>;
  remove: () => Promise<boolean>;
}

export function useAlerts(portfolioId: string | null): AlertsState {
  const [loaded, setLoaded] = useState<{ portfolioId: string; alert: Alert | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ref, setRef] = useState<string | null>(null);
  const current = useRef(portfolioId);
  current.current = portfolioId;

  useEffect(() => {
    setError(null);
    if (portfolioId === null) { setLoaded(null); return; }
    let cancelled = false;
    void (async () => {
      try {
        const alerts = await listAlerts(await getSupabase());
        if (!cancelled) setLoaded({ portfolioId, alert: alerts.find(a => a.portfolioId === portfolioId) ?? null });
      } catch {
        // Not available, or not reachable: either way, show nothing.
        if (!cancelled) setLoaded(null);
      }
    })();
    return () => { cancelled = true; };
  }, [portfolioId]);

  const act = useCallback(async (run: (id: string) => Promise<Alert | null>): Promise<boolean> => {
    const id = current.current;
    if (id === null) return false;
    setBusy(true);
    setError(null);
    setRef(null);
    try {
      const alert = await run(id);
      if (current.current === id) setLoaded({ portfolioId: id, alert });
      return true;
    } catch (err) {
      if (current.current === id) {
        const e = toSyncError(err);
        setError(e.code);
        setRef(e.ref);
      }
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  const save = useCallback((input: AlertSettingsInput) =>
    act(async id => saveAlert(await getSupabase(), id, input)), [act]);
  const remove = useCallback(() =>
    act(async id => { await deleteAlert(await getSupabase(), id); return null; }), [act]);

  const mine = loaded !== null && loaded.portfolioId === portfolioId ? loaded : null;
  return { available: mine !== null, alert: mine?.alert ?? null, busy, error, errorRef: ref, save, remove };
}
