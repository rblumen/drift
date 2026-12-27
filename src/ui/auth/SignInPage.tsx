// /sign-in (spec §5.1, #272): email + password, an emailed sign-in link, and
// forgot password, then the authenticator code when the user has TOTP on.
// Invite-only during the alpha; unlisted (reached by URL only).
//
// Errors never say whether an address has an account: a wrong password reads
// "Check your email and password", and both email actions always answer "If
// that address has an account, a link is on its way".

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { navigate } from '../../routes';
import { getSupabase } from '../../sync/supabaseClient';
import { signOut, useSession } from '../../sync/session';
import { AuthShell } from './AuthShell';
import { LegalLinks } from '../legal/LegalLinks';
import { emailRedirectBase, environmentMessage, MSG } from './authLogic';
import { pendingTotpFactor } from './mfa';
import {
  Field, FormError, Loading, Notice, RouteLink, TotpCodeForm,
  primaryButtonClass, secondaryButtonClass, textButtonClass,
} from './controls';

type Step =
  | { kind: 'form' }
  | { kind: 'checking' }
  | { kind: 'mfa'; factorId: string }
  | { kind: 'signedIn' };

export default function SignInPage() {
  const session = useSession();
  const [step, setStep] = useState<Step>({ kind: 'form' });
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // True once this page signs someone in itself; the arrival check below then
  // stays out of the way.
  const signingIn = useRef(false);

  // Arriving with a session (a magic link that still needs the code, or a
  // return visit): ask for the code if one is due, else say who's signed in.
  const signedInId = session.status === 'signedIn' ? session.userId : null;
  useEffect(() => {
    if (!signedInId || signingIn.current) return;
    let live = true;
    setStep(s => (s.kind === 'form' ? { kind: 'checking' } : s));
    (async () => {
      try {
        const factorId = await pendingTotpFactor(await getSupabase());
        if (live) setStep(s => (s.kind === 'checking' ? (factorId ? { kind: 'mfa', factorId } : { kind: 'signedIn' }) : s));
      } catch {
        if (live) setStep(s => (s.kind === 'checking' ? { kind: 'form' } : s));
      }
    })();
    return () => { live = false; };
  }, [signedInId]);

  async function withClient(run: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await run();
    } catch (err) {
      setError(environmentMessage(err) ?? MSG.generic);
    } finally {
      setBusy(false);
    }
  }

  function needEmail(): boolean {
    if (email.trim()) return true;
    setError('Enter your email address first.');
    return false;
  }

  function onPasswordSignIn(e: FormEvent) {
    e.preventDefault();
    if (!email.trim() || !password) { setError(MSG.badCredentials); return; }
    signingIn.current = true;
    void withClient(async () => {
      const client = await getSupabase();
      const { error: err } = await client.auth.signInWithPassword({ email: email.trim(), password });
      if (err) { signingIn.current = false; setError(environmentMessage(err) ?? MSG.badCredentials); return; }
      setPassword('');
      let factorId: string | null;
      try {
        factorId = await pendingTotpFactor(client);
      } catch (mfaErr) {
        // Can't tell whether a code is due: don't leave a half-signed-in session.
        await signOut().catch(() => {});
        signingIn.current = false;
        throw mfaErr;
      }
      if (factorId) setStep({ kind: 'mfa', factorId });
      else navigate('home');
    });
  }

  function onEmailLink() {
    if (!needEmail()) return;
    void withClient(async () => {
      const client = await getSupabase();
      const { error: err } = await client.auth.signInWithOtp({
        email: email.trim(),
        options: { shouldCreateUser: false, emailRedirectTo: emailRedirectBase() },
      });
      const env = err ? environmentMessage(err) : null;
      if (env) setError(env);
      else setNotice(MSG.linkSent);
    });
  }

  function onForgotPassword() {
    if (!needEmail()) return;
    void withClient(async () => {
      const client = await getSupabase();
      const { error: err } = await client.auth.resetPasswordForEmail(email.trim(), {
        redirectTo: emailRedirectBase(),
      });
      const env = err ? environmentMessage(err) : null;
      if (env) setError(env);
      else setNotice(MSG.linkSent);
    });
  }

  if (step.kind === 'checking' || (session.status === 'loading' && step.kind === 'form')) {
    return <AuthShell title="Sign in to Drift"><Loading /></AuthShell>;
  }

  if (step.kind === 'mfa') {
    return (
      <AuthShell title="Two-step verification">
        <TotpCodeForm
          factorId={step.factorId}
          onVerified={() => navigate('home')}
          onCancel={() => {
            void signOut().catch(() => {}).finally(() => { signingIn.current = false; setStep({ kind: 'form' }); });
          }}
        />
      </AuthShell>
    );
  }

  if (step.kind === 'signedIn' && session.status === 'signedIn') {
    return (
      <AuthShell title="You're signed in">
        <p>
          Signed in as <span className="font-medium text-ink">{session.email ?? 'your account'}</span>.
        </p>
        <div className="mt-5 space-y-3">
          <button type="button" className={primaryButtonClass} onClick={() => navigate('home')}>Go to Drift</button>
          <button type="button" className={secondaryButtonClass} onClick={() => navigate('profile')}>Profile</button>
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Sign in to Drift">
      <form onSubmit={onPasswordSignIn} noValidate className="space-y-4">
        <Field
          label="Email"
          type="email"
          name="email"
          autoComplete="email"
          inputMode="email"
          autoCapitalize="none"
          spellCheck={false}
          required
          value={email}
          onChange={e => setEmail(e.target.value)}
        />
        <Field
          label="Password"
          type="password"
          name="password"
          autoComplete="current-password"
          value={password}
          onChange={e => setPassword(e.target.value)}
        />
        <FormError>{error}</FormError>
        <Notice>{notice}</Notice>
        <button type="submit" className={primaryButtonClass} disabled={busy}>
          {busy ? 'Working…' : 'Sign in'}
        </button>
        <button type="button" className={secondaryButtonClass} onClick={onEmailLink} disabled={busy}>
          Email me a sign-in link
        </button>
        <div className="text-center">
          <button type="button" className={textButtonClass} onClick={onForgotPassword} disabled={busy}>
            Forgot password?
          </button>
        </div>
      </form>

      <div className="mt-6 border-t border-line pt-5 text-[14px]">
        <p>Drift accounts are invite-only during the alpha.</p>
        <p className="mt-2">
          <RouteLink to="waitlist">Tell me when the beta opens</RouteLink>
        </p>
        <p className="mt-4">
          Or <RouteLink to="home">keep using Drift as a guest</RouteLink>. No signup, and your data stays in this browser.
        </p>
        <p className="mt-4 text-[13px] text-muted-3">
          <LegalLinks />
        </p>
      </div>
    </AuthShell>
  );
}
