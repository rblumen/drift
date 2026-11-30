// New password + confirm, used by /set-password and Profile (#272). Minimum
// length matches Supabase's setting (10); Supabase has the final say and its
// rejections are reworded by passwordUpdateMessage().
//
// Both projects have "Secure password change" on, so a session that's been
// signed in for a while must confirm with a code first: Supabase answers
// `reauthentication_needed`, this form calls reauthenticate() (which emails the
// Reauthentication template's 6-digit code), and the retry carries it as the
// nonce.

import { useState, type FormEvent } from 'react';
import { getSupabase } from '../../sync/supabaseClient';
import { errorCode, MIN_PASSWORD_LENGTH, passwordProblem, passwordUpdateMessage } from './authLogic';
import { Field, FormError, Notice, primaryButtonClass } from './controls';

const NEEDS_REAUTH = new Set(['reauthentication_needed', 'reauth_nonce_missing']);

export function NewPasswordForm({
  email,
  submitLabel,
  onDone,
}: {
  email: string | null;
  submitLabel: string;
  onDone: () => void;
}) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [nonce, setNonce] = useState<string | null>(null); // null: no code asked for yet
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const problem = passwordProblem(password, confirm);
    if (problem) { setError(problem); return; }
    if (nonce !== null && !nonce.trim()) { setError('Enter the code we emailed you.'); return; }
    setBusy(true);
    setError(null);
    try {
      const client = await getSupabase();
      const { error: err } = await client.auth.updateUser(
        nonce !== null ? { password, nonce: nonce.trim() } : { password },
      );
      if (err && NEEDS_REAUTH.has(errorCode(err) ?? '') && nonce === null) {
        const sent = await client.auth.reauthenticate();
        if (sent.error) { setError(passwordUpdateMessage(sent.error)); return; }
        setNonce('');
        return;
      }
      if (err) {
        setError(errorCode(err) === 'reauthentication_not_valid' ? "That code didn't work. Check the email and try again." : passwordUpdateMessage(err));
        return;
      }
      setPassword('');
      setConfirm('');
      setNonce(null);
      onDone();
    } catch (err) {
      setError(passwordUpdateMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      {/* Lets password managers save the new password against the right account. */}
      <input type="text" name="username" autoComplete="username" value={email ?? ''} readOnly hidden />
      <Field
        label="New password"
        type="password"
        name="new-password"
        autoComplete="new-password"
        minLength={MIN_PASSWORD_LENGTH}
        hint={`At least ${MIN_PASSWORD_LENGTH} characters.`}
        value={password}
        onChange={e => setPassword(e.target.value)}
      />
      <Field
        label="Confirm new password"
        type="password"
        name="confirm-password"
        autoComplete="new-password"
        minLength={MIN_PASSWORD_LENGTH}
        value={confirm}
        onChange={e => setConfirm(e.target.value)}
      />
      {nonce !== null && (
        <>
          <Notice>For security, we emailed you a confirmation code. Enter it to save your new password.</Notice>
          <Field
            label="Confirmation code"
            name="nonce"
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
            value={nonce}
            onChange={e => setNonce(e.target.value)}
          />
        </>
      )}
      <FormError>{error}</FormError>
      <button type="submit" className={primaryButtonClass} disabled={busy}>
        {busy ? 'Saving…' : submitLabel}
      </button>
    </form>
  );
}
