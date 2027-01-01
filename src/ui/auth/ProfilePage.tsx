// /profile (spec §5.1, #272): the signed-in email, sign out (this device or
// everywhere), change password,
// Security → authenticator app (TOTP: enroll with a QR code or the secret,
// confirm with a code; list and remove), and deleting the profile (§5.8). Not signed in → /sign-in.

import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import type { Factor } from '@supabase/supabase-js';
import { navigate } from '../../routes';
import { getSupabase } from '../../sync/supabaseClient';
import { useSession } from '../../sync/session';
import { ConfirmDialog } from '../ConfirmDialog';
import { AuthShell } from './AuthShell';
import { environmentMessage, MSG, normalizeTotp } from './authLogic';
import { clearFlash, peekFlash } from './flash';
import {
  Field, FormError, Loading, Notice, TotpCodeForm,
  primaryButtonClass, secondaryButtonClass,
} from './controls';
import { NewPasswordForm } from './NewPasswordForm';
import { QrCode } from './QrCode';
import { useTotpGate } from './useTotpGate';
import { totpIssuer } from './mfa';
import { SignOutDialog } from '../account/SignOutDialog';
import { DeleteProfile } from './DeleteProfile';

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-6 border-t border-line pt-5 first:mt-0 first:border-t-0 first:pt-0">
      <h2 className="text-[16px] font-semibold text-ink">{title}</h2>
      <div className="mt-3">{children}</div>
    </section>
  );
}

export default function ProfilePage() {
  const session = useSession();
  const userId = session.status === 'signedIn' ? session.userId : null;
  const [gate, recheck] = useTotpGate(userId);
  const [flash] = useState(peekFlash);
  useEffect(() => { clearFlash(); }, []);

  useEffect(() => {
    if (session.status === 'guest') navigate('sign-in', { replace: true });
  }, [session.status]);

  if (session.status !== 'signedIn' || gate.status === 'checking') {
    return <AuthShell title="Profile"><Loading /></AuthShell>;
  }
  if (gate.status === 'needsCode') {
    return (
      <AuthShell title="Two-step verification">
        <TotpCodeForm factorId={gate.factorId} onVerified={recheck} submitLabel="Continue" />
      </AuthShell>
    );
  }
  if (gate.status === 'error') {
    return <AuthShell title="Profile"><FormError>{MSG.generic}</FormError></AuthShell>;
  }

  return (
    <AuthShell title="Profile">
      {flash && <div className="mb-5"><Notice>{flash}</Notice></div>}
      <Section title="Account">
        <p>
          Signed in as <span className="break-all font-medium text-ink">{session.email ?? 'your account'}</span>
        </p>
        <SignOutButton />
      </Section>
      <Section title="Password">
        <ChangePassword email={session.email} />
      </Section>
      <Section title="Security">
        <AuthenticatorApp />
      </Section>
      <Section title="Delete my Drift user profile">
        <DeleteProfile />
      </Section>
    </AuthShell>
  );
}

// Two ways out: this device (the default, as in the account menu), or every
// device and browser signed in to the account.
function SignOutButton() {
  const [open, setOpen] = useState<'here' | 'everywhere' | null>(null);
  return (
    <div className="mt-4 space-y-3">
      <button type="button" className={secondaryButtonClass} onClick={() => setOpen('here')}>
        Sign out
      </button>
      <button type="button" className={secondaryButtonClass} onClick={() => setOpen('everywhere')}>
        Sign out everywhere
      </button>
      <p className="text-[13px] text-muted-1">
        Sign out everywhere also signs out your other devices and browsers. Use it if you signed in
        on a computer you don't control, or lost a device.
      </p>
      <SignOutDialog open={open !== null} everywhere={open === 'everywhere'} onClose={() => setOpen(null)} />
    </div>
  );
}

function ChangePassword({ email }: { email: string | null }) {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);
  if (!open) {
    return (
      <div className="space-y-3">
        <Notice>{done ? 'Your password is changed.' : null}</Notice>
        <button type="button" className={secondaryButtonClass} onClick={() => { setOpen(true); setDone(false); }}>
          Change password
        </button>
      </div>
    );
  }
  return (
    <div className="space-y-3">
      <NewPasswordForm email={email} submitLabel="Save new password" onDone={() => { setOpen(false); setDone(true); }} />
      <button type="button" className={secondaryButtonClass} onClick={() => setOpen(false)}>Cancel</button>
    </div>
  );
}

type Enrollment = { factorId: string; qrCode: string; secret: string };

function AuthenticatorApp() {
  const [factors, setFactors] = useState<Factor[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [removing, setRemoving] = useState<Factor | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const client = await getSupabase();
      const { data, error: err } = await client.auth.mfa.listFactors();
      if (err) throw err;
      setFactors(data.totp.filter(f => f.status === 'verified'));
    } catch (err) {
      setError(environmentMessage(err) ?? MSG.generic);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await task();
    } catch (err) {
      setError(environmentMessage(err) ?? MSG.generic);
    } finally {
      setBusy(false);
    }
  }

  function startEnroll() {
    void run(async () => {
      const client = await getSupabase();
      // Clear out any half-finished setup from before, so it can't pile up.
      const listed = await client.auth.mfa.listFactors();
      if (listed.error) throw listed.error;
      for (const f of listed.data.all) {
        if (f.factor_type === 'totp' && f.status === 'unverified') {
          await client.auth.mfa.unenroll({ factorId: f.id });
        }
      }
      const { data, error: err } = await client.auth.mfa.enroll({ factorType: 'totp', issuer: totpIssuer() });
      if (err) throw err;
      setEnrollment({ factorId: data.id, qrCode: data.totp.qr_code, secret: data.totp.secret });
    });
  }

  function cancelEnroll() {
    const pending = enrollment;
    setEnrollment(null);
    if (pending) {
      void getSupabase()
        .then(c => c.auth.mfa.unenroll({ factorId: pending.factorId }))
        .catch(() => {});
    }
  }

  function confirmRemove() {
    const factor = removing;
    setRemoving(null);
    if (!factor) return;
    void run(async () => {
      const client = await getSupabase();
      const { error: err } = await client.auth.mfa.unenroll({ factorId: factor.id });
      if (err) throw err;
      // Drop the aal2 claim tied to the removed factor.
      await client.auth.refreshSession().catch(() => {});
      setNotice('Authenticator app removed. Sign-in now needs only your password or an email link.');
      await load();
    });
  }

  if (enrollment) {
    return (
      <EnrollTotp
        enrollment={enrollment}
        onCancel={cancelEnroll}
        onVerified={() => {
          setEnrollment(null);
          setNotice('Authenticator app added. Drift will ask for a code each time you sign in.');
          void load();
        }}
      />
    );
  }

  if (!factors) {
    return error ? <FormError>{error}</FormError> : <Loading />;
  }

  return (
    <div className="space-y-4">
      <Notice>{notice}</Notice>
      {factors.length === 0 ? (
        <>
          <p>Add an authenticator app (such as 1Password, Google Authenticator, or Authy) to ask for a 6-digit code at each sign-in.</p>
          <button type="button" className={primaryButtonClass} onClick={startEnroll} disabled={busy}>
            {busy ? 'Starting…' : 'Add an authenticator app'}
          </button>
        </>
      ) : (
        <ul className="divide-y divide-line rounded-lg border border-line">
          {factors.map(f => (
            <li key={f.id} className="flex flex-wrap items-center justify-between gap-3 px-3 py-3">
              <div>
                <p className="font-medium text-ink">{f.friendly_name || 'Authenticator app'}</p>
                <p className="text-[13px] text-muted-1">Added {new Date(f.created_at).toLocaleDateString()}</p>
              </div>
              <button
                type="button"
                className="min-h-[44px] rounded-lg border border-line bg-white px-4 text-[14px] font-medium text-danger hover:border-danger-hover-border focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-300"
                onClick={() => setRemoving(f)}
                disabled={busy}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <FormError>{error}</FormError>
      <ConfirmDialog
        open={removing !== null}
        title="Remove authenticator app?"
        message="Sign-in will no longer ask for a code. You can add an app again any time."
        confirmLabel="Remove"
        destructive
        onConfirm={confirmRemove}
        onCancel={() => setRemoving(null)}
      />
    </div>
  );
}

function EnrollTotp({
  enrollment,
  onVerified,
  onCancel,
}: {
  enrollment: Enrollment;
  onVerified: () => void;
  onCancel: () => void;
}) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const digits = normalizeTotp(code);
    if (!digits) { setError('Enter the 6-digit code your app shows.'); return; }
    setBusy(true);
    setError(null);
    try {
      const client = await getSupabase();
      const { error: err } = await client.auth.mfa.challengeAndVerify({ factorId: enrollment.factorId, code: digits });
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
      <p>Scan this code with your authenticator app.</p>
      <QrCode dataUri={enrollment.qrCode} label="QR code for your authenticator app" />
      <div>
        <p className="text-[14px]">Can't scan it? Enter this key in the app instead:</p>
        <p className="mt-1.5 select-all break-all rounded-lg bg-tint px-3 py-2 font-mono text-[14px] text-ink">
          {enrollment.secret}
        </p>
      </div>
      <Field
        label="Code from the app"
        name="totp"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9 ]*"
        maxLength={7}
        value={code}
        onChange={e => setCode(e.target.value)}
      />
      <FormError>{error}</FormError>
      <button type="submit" className={primaryButtonClass} disabled={busy}>
        {busy ? 'Checking…' : 'Turn on'}
      </button>
      <button type="button" className={secondaryButtonClass} onClick={onCancel} disabled={busy}>
        Cancel
      </button>
    </form>
  );
}
