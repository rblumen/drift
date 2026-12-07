// /waitlist (spec-account-linking §5.2): "Tell me when the beta opens".
//
// Posts to Drift's own API with fetch; it never loads the Supabase client
// (src/routes.ts keeps this route out of AUTH_ROUTES). Honeypot: a hidden
// `website` field real visitors never fill; bots that do get a fake success.

import { useState, type FormEvent } from 'react';
import { AuthShell } from '../auth/AuthShell';
import { navigate } from '../../routes';

/** Keep in step with HEARD_FROM in api/v1/waitlist.ts. */
export const HEARD_FROM_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'search', label: 'Web search' },
  { value: 'reddit', label: 'Reddit' },
  { value: 'bogleheads', label: 'Bogleheads forum' },
  { value: 'friend_family', label: 'Friend or family' },
  { value: 'social', label: 'Social media' },
  { value: 'other', label: 'Somewhere else' },
];

type Status = 'idle' | 'sending' | 'done' | 'invalid' | 'limited' | 'error';

const inputClass =
  'mt-1 block w-full rounded-lg border border-line bg-white px-3 py-2 text-[15px] text-ink ' +
  'placeholder:text-faint focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand-100';
const labelClass = 'block text-[13px] font-medium text-ink';

export default function WaitlistPage() {
  const [email, setEmail] = useState('');
  const [note, setNote] = useState('');
  const [heardFrom, setHeardFrom] = useState('');
  const [heardFromDetail, setHeardFromDetail] = useState('');
  const [updatesOptIn, setUpdatesOptIn] = useState(false);
  const [website, setWebsite] = useState('');
  const [status, setStatus] = useState<Status>('idle');

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (status === 'sending') return;
    setStatus('sending');
    try {
      const res = await fetch('/api/v1/waitlist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          interest: 'beta',
          heardFrom: heardFrom || undefined,
          heardFromDetail: heardFromDetail || undefined,
          note: note || undefined,
          updatesOptIn,
          website,
        }),
      });
      if (res.ok) setStatus('done');
      else if (res.status === 400) setStatus('invalid');
      else if (res.status === 429) setStatus('limited');
      else setStatus('error');
    } catch {
      setStatus('error');
    }
  }

  if (status === 'done') {
    return (
      <AuthShell title="You're on the list">
        <p role="status">Thanks. I'll email you once, when the Drift beta opens.</p>
        <p className="mt-4">
          <BackLink />
        </p>
      </AuthShell>
    );
  }

  const message =
    status === 'invalid' ? 'That email address or one of the answers doesn\'t look right. Please check it and try again.'
    : status === 'limited' ? 'Too many sign-ups from this connection. Please try again in an hour.'
    : status === 'error' ? 'Something went wrong on our side. Please try again in a moment.'
    : null;

  return (
    <AuthShell title="Tell me when the beta opens">
      <p>
        Drift accounts are invite-only for now. Leave your email and I'll let you know when the beta
        opens. Drift will keep working in Guest Mode (local only) in the meantime.
      </p>
      <form className="mt-5 flex flex-col gap-4" onSubmit={onSubmit} noValidate={false}>
        <div>
          <label htmlFor="wl-email" className={labelClass}>Email</label>
          <input
            id="wl-email" type="email" required maxLength={254} autoComplete="email"
            value={email} onChange={e => setEmail(e.target.value)}
            className={inputClass} placeholder="you@example.com"
          />
        </div>
        <div>
          <label htmlFor="wl-note" className={labelClass}>
            Which brokerages do you use? <span className="font-normal text-muted-2">(optional)</span>
          </label>
          <input
            id="wl-note" type="text" maxLength={300} autoComplete="off"
            value={note} onChange={e => setNote(e.target.value)}
            className={inputClass} placeholder="Schwab, Fidelity, Empower…"
          />
        </div>
        <div>
          <label htmlFor="wl-heard" className={labelClass}>
            How did you hear about Drift? <span className="font-normal text-muted-2">(optional)</span>
          </label>
          <select
            id="wl-heard" value={heardFrom} onChange={e => setHeardFrom(e.target.value)}
            className={inputClass}
          >
            <option value="">Choose one</option>
            {HEARD_FROM_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          {heardFrom !== '' && (
            <input
              aria-label="More detail about how you heard (optional)"
              type="text" maxLength={200} autoComplete="off"
              value={heardFromDetail} onChange={e => setHeardFromDetail(e.target.value)}
              className={inputClass} placeholder="Any detail, such as which forum or who told you"
            />
          )}
        </div>
        <label className="flex items-start gap-2 text-[14px] text-ink">
          <input
            type="checkbox" checked={updatesOptIn} onChange={e => setUpdatesOptIn(e.target.checked)}
            className="mt-1 h-4 w-4 rounded border-line accent-brand"
          />
          <span>Email me Drift news</span>
        </label>

        {/* Honeypot: hidden from people and assistive tech, never focusable. */}
        <div aria-hidden="true" style={{ position: 'absolute', left: '-10000px', width: 1, height: 1, overflow: 'hidden' }}>
          <label htmlFor="wl-website">Website</label>
          <input
            id="wl-website" name="website" type="text" tabIndex={-1} autoComplete="off"
            value={website} onChange={e => setWebsite(e.target.value)}
          />
        </div>

        {message && <p role="alert" className="text-[14px] text-danger">{message}</p>}

        <button
          type="submit" disabled={status === 'sending'}
          className="inline-flex items-center justify-center rounded-lg bg-brand-600 px-4 py-2.5 text-[14px] font-semibold text-white transition-colors hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {status === 'sending' ? 'Sending…' : 'Tell me when it opens'}
        </button>
        <p className="text-[12.5px] text-muted-2">
          Your email is used only to tell you about the beta (and Drift news, if you check the box).
          Pressing the button sends what you typed here to Drift's server. Nothing from your portfolio is sent.
        </p>
      </form>
      <p className="mt-4"><BackLink /></p>
    </AuthShell>
  );
}

function BackLink() {
  return (
    <a
      href="/"
      className="font-medium text-brand underline"
      onClick={e => { e.preventDefault(); navigate('home'); }}
    >
      Back to Drift
    </a>
  );
}
