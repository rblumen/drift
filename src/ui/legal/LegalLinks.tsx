// Links to the Beta Terms and Privacy Notice (spec §5.11, #460), for the app and
// landing footers, sign-in and Profile. While the documents are drafts they say
// so, and nobody is told they have agreed to them.
import { isDraft } from '../../legal/versions';

export function LegalLinks({ className = '', agree = false }: { className?: string; agree?: boolean }) {
  const draft = isDraft();
  const link = 'underline underline-offset-2 hover:text-muted-1';
  const terms = <a href="/terms" className={link}>Beta Terms</a>;
  const privacy = <a href="/privacy" className={link}>Privacy Notice</a>;
  if (draft) {
    return <span className={className} data-legal-links>{terms} · {privacy} (drafts, not yet in effect)</span>;
  }
  return agree
    ? <span className={className} data-legal-links>By using Drift you agree to the {terms}. {privacy}</span>
    : <span className={className} data-legal-links>{terms} · {privacy}</span>;
}
