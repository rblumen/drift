// Whether a signed-in page must first ask for the authenticator code (#272).
// A session can be at aal1 while the user has TOTP on: they opened a reset or
// sign-in link, or left the sign-in page before entering the code. Pages that
// change the account wait for aal2 (Supabase also requires it for password
// changes and factor removal once a factor is verified).

import { useEffect, useState } from 'react';
import { getSupabase } from '../../sync/supabaseClient';
import { pendingTotpFactor } from './mfa';

export type TotpGate =
  | { status: 'checking' }
  | { status: 'clear' }
  | { status: 'needsCode'; factorId: string }
  | { status: 'error' };

/** Checks once per signed-in user id (null while not signed in). Call
 *  `recheck` after a successful code. */
export function useTotpGate(userId: string | null): [TotpGate, () => void] {
  const [gate, setGate] = useState<TotpGate>({ status: 'checking' });
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!userId) return;
    let live = true;
    setGate({ status: 'checking' });
    (async () => {
      try {
        const factorId = await pendingTotpFactor(await getSupabase());
        if (live) setGate(factorId ? { status: 'needsCode', factorId } : { status: 'clear' });
      } catch {
        if (live) setGate({ status: 'error' });
      }
    })();
    return () => { live = false; };
  }, [userId, tick]);

  return [gate, () => setTick(t => t + 1)];
}
