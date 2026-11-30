// /set-password (spec §5.1, #272): where invite and reset links land after
// /auth/confirm signs the user in. Needs a session; asks for the authenticator
// code first if the user has one (a reset link signs in at aal1 only).

import { navigate } from '../../routes';
import { useSession } from '../../sync/session';
import { AuthShell } from './AuthShell';
import { MSG } from './authLogic';
import { FormError, Loading, RouteLink, TotpCodeForm } from './controls';
import { NewPasswordForm } from './NewPasswordForm';
import { useTotpGate } from './useTotpGate';

export default function SetPasswordPage() {
  const session = useSession();
  const userId = session.status === 'signedIn' ? session.userId : null;
  const [gate, recheck] = useTotpGate(userId);

  if (session.status === 'loading') {
    return <AuthShell title="Set your password"><Loading /></AuthShell>;
  }

  if (session.status === 'guest') {
    return (
      <AuthShell title="Set your password">
        <p>Open this page from the link in your invitation or password reset email. That link may have expired.</p>
        <p className="mt-5"><RouteLink to="sign-in">Request a new link</RouteLink></p>
      </AuthShell>
    );
  }

  if (gate.status === 'checking') {
    return <AuthShell title="Set your password"><Loading /></AuthShell>;
  }

  if (gate.status === 'error') {
    return (
      <AuthShell title="Set your password">
        <FormError>{MSG.generic}</FormError>
        <p className="mt-5"><RouteLink to="sign-in">Go to sign in</RouteLink></p>
      </AuthShell>
    );
  }

  if (gate.status === 'needsCode') {
    return (
      <AuthShell title="Two-step verification">
        <TotpCodeForm factorId={gate.factorId} onVerified={recheck} submitLabel="Continue" />
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Set your password">
      <p className="mb-5">
        Choose a password for <span className="font-medium text-ink">{session.email ?? 'your account'}</span>.
      </p>
      <NewPasswordForm email={session.email} submitLabel="Save password" onDone={() => navigate('home')} />
    </AuthShell>
  );
}
