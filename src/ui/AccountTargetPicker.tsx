// Where one incoming account goes: an existing account, a new one, or nowhere.
// Shared by every source that brings accounts in (a broker file's review step
// and a linked brokerage account), so the choice reads the same everywhere (#378).
import type { Account, AccountType } from '../engine/types';
import { ACCT_TYPE_LABEL } from './fmt';

/** Picker value for "create a new account from this one". */
export const NEW_ACCOUNT = '__new__';

export interface NewAccountDraft {
  /** Fixed for the draft's life, so confirming twice never creates two accounts. */
  id: string;
  name: string;
  /** '' until the user, or a suggestion they can see, picks one. */
  type: AccountType | '';
}

/** A draft can become an account: it has a name and a type the user has seen. */
export const draftReady = (d: NewAccountDraft | undefined): d is NewAccountDraft & { type: AccountType } =>
  d !== undefined && d.name.trim() !== '' && d.type !== '';

const fieldCls = 'border rounded-lg px-2.5 py-1.5 text-sm bg-white min-w-0 max-w-full';

interface Props {
  /** The incoming account's name, for the controls' labels. */
  label: string;
  /** '' (skip), an account id, or NEW_ACCOUNT. */
  value: string;
  onChange: (value: string) => void;
  accounts: Account[];
  /** Offer "Create a new account". */
  canCreate: boolean;
  draft: NewAccountDraft | undefined;
  onDraftChange: (draft: NewAccountDraft) => void;
  /** Hide the new-account editor (the choice can't be used as it stands). */
  hideDraft?: boolean;
  /** Right-align the new-account editor under a right-hand picker. */
  alignEnd?: boolean;
}

/** Renders as siblings of a `flex flex-wrap` row: the picker, then the new-account editor on its own line. */
export function AccountTargetPicker({
  label, value, onChange, accounts, canCreate, draft, onDraftChange, hideDraft, alignEnd,
}: Props) {
  const creating = value === NEW_ACCOUNT && draft !== undefined && !hideDraft;
  return (
    <>
      <select
        value={value}
        onChange={e => onChange(e.target.value)}
        aria-label={`Account for ${label}`}
        className={`${fieldCls} border-line min-w-44`}
      >
        <option value="">— skip —</option>
        {accounts.map(a => (
          <option key={a.id} value={a.id}>{a.name}</option>
        ))}
        {canCreate && <option value={NEW_ACCOUNT}>Create a new account</option>}
      </select>
      {creating && (
        <div className={`basis-full flex items-center gap-2 flex-wrap ${alignEnd ? 'justify-end' : ''}`}>
          <input
            value={draft.name}
            onChange={e => onDraftChange({ ...draft, name: e.target.value })}
            placeholder="Account name"
            aria-label={`New account name for ${label}`}
            className={`${fieldCls} border-line w-56`}
          />
          <select
            value={draft.type}
            onChange={e => onDraftChange({ ...draft, type: e.target.value as AccountType | '' })}
            aria-label={`New account type for ${label}`}
            className={`${fieldCls} min-w-44 ${draft.type ? 'border-line' : 'border-warn-banner-border'}`}
          >
            <option value="">Choose a type</option>
            {(Object.keys(ACCT_TYPE_LABEL) as AccountType[]).map(t => (
              <option key={t} value={t}>{ACCT_TYPE_LABEL[t]}</option>
            ))}
          </select>
        </div>
      )}
      {creating && !draft.type && (
        <p className={`basis-full m-0 text-xs text-warn ${alignEnd ? 'text-right' : ''}`}>
          Choose the account type: it decides which asset classes belong here.
        </p>
      )}
    </>
  );
}
