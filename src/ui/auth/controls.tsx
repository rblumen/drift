// Form controls shared by the auth pages (#272). Mobile-first (spec §5.10):
// 16px inputs (no iOS zoom on focus), 44px touch targets, visible focus rings.

import { useId, useState, type FormEvent, type InputHTMLAttributes, type ReactNode } from 'react';
import { navigate, ROUTE_PATHS, type Route } from '../../routes';
import { getSupabase } from '../../sync/supabaseClient';
import { environmentMessage, MSG, normalizeTotp } from './authLogic';

const focusRing = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-300 focus-visible:ring-offset-1';

export const inputClass =
  'block w-full min-h-[44px] rounded-lg border border-line bg-white px-3 py-2 text-[16px] text-ink ' +
  'placeholder:text-muted-3 focus:border-brand-400 ' + focusRing;

export const primaryButtonClass =
  'inline-flex w-full min-h-[44px] items-center justify-center rounded-lg bg-brand-600 px-4 text-[15px] ' +
  'font-semibold text-white transition-colors hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-50 ' + focusRing;

export const secondaryButtonClass =
  'inline-flex w-full min-h-[44px] items-center justify-center rounded-lg border border-line bg-white px-4 ' +
  'text-[15px] font-medium text-ink transition-colors hover:border-muted-2 disabled:cursor-not-allowed ' +
  'disabled:opacity-50 ' + focusRing;

export const textButtonClass =
  'inline-flex min-h-[44px] items-center rounded text-[14px] font-medium text-brand underline ' +
  'underline-offset-2 hover:text-brand-ink ' + focusRing;

interface FieldProps extends InputHTMLAttributes<HTMLInputElement> {
  label: string;
  hint?: ReactNode;
}

/** A labelled input. `hint` is tied to the input with aria-describedby. */
export function Field({ label, hint, id, ...input }: FieldProps) {
  const auto = useId();
  const inputId = id ?? auto;
  const hintId = hint ? `${inputId}-hint` : undefined;
  return (
    <div>
      <label htmlFor={inputId} className="mb-1.5 block text-[14px] font-medium text-ink">{label}</label>
      <input id={inputId} aria-describedby={hintId} className={inputClass} {...input} />
      {hint && <p id={hintId} className="mt-1.5 text-[13px] text-muted-1">{hint}</p>}
    </div>
  );
}

/** An error for the form above it, announced to screen readers. */
export function FormError({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <p role="alert" className="rounded-lg border border-danger-hover-border bg-danger-bg px-3 py-2 text-[14px] text-danger">
      {children}
    </p>
  );
}

/** A neutral confirmation ("a link is on its way"), announced politely. */
export function Notice({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <p role="status" className="rounded-lg border border-info-border bg-info-bg px-3 py-2 text-[14px] text-info">
      {children}
    </p>
  );
}

/** An in-app link that changes route without reloading. */
export function RouteLink({ to, children, className }: { to: Route; children: ReactNode; className?: string }) {
  return (
    <a
      href={ROUTE_PATHS[to]}
      className={className ?? 'font-medium text-brand underline underline-offset-2 hover:text-brand-ink ' + focusRing}
      onClick={e => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        navigate(to);
      }}
    >
      {children}
    </a>
  );
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return <p role="status" className="text-[15px] text-muted-1">{label}</p>;
}

/**
 * The 6-digit authenticator code step (spec §5.1). Verifies against one
 * factor; the library then upgrades the stored session to aal2.
 */
export function TotpCodeForm({
  factorId,
  onVerified,
  onCancel,
  submitLabel = 'Verify',
}: {
  factorId: string;
  onVerified: () => void;
  onCancel?: () => void;
  submitLabel?: string;
}) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const digits = normalizeTotp(code);
    if (!digits) { setError('Enter the 6-digit code from your authenticator app.'); return; }
    setBusy(true);
    setError(null);
    try {
      const client = await getSupabase();
      const { error: err } = await client.auth.mfa.challengeAndVerify({ factorId, code: digits });
      if (err) { setError(environmentMessage(err) ?? MSG.badCode); setCode(''); return; }
      onVerified();
    } catch (err) {
      setError(environmentMessage(err) ?? MSG.generic);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      <p>Enter the 6-digit code from your authenticator app.</p>
      <Field
        label="Authentication code"
        name="totp"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9 ]*"
        maxLength={7}
        autoFocus
        value={code}
        onChange={e => setCode(e.target.value)}
      />
      <FormError>{error}</FormError>
      <button type="submit" className={primaryButtonClass} disabled={busy}>
        {busy ? 'Checking…' : submitLabel}
      </button>
      {onCancel && (
        <button type="button" className={secondaryButtonClass} onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      )}
    </form>
  );
}
