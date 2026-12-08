// Accounts screen → linked accounts (spec-account-linking §5.5): connect, assign and
// map, sync, reconnect, unlink, remove. Signed-in mode only, where linking is available.

import { useState } from 'react';
import type { Account, Position } from '../../engine/types';
import type { Linking } from '../../sync/useLinking';
import type { LinkedState } from '../../sync/useLinkedData';
import type { Connection, OwnAccount } from '../../sync/linkedApi';
import {
  accountLabel, isStale, suggestedType, syncedText, type MapTarget, type UnlinkMode,
} from '../../sync/linkedRules';
import { Card, StatusChip } from '../card';
import { btnDestructiveQuiet, btnGhostCompact, btnPrimaryCompact } from '../buttons';
import { AccountTargetPicker, NEW_ACCOUNT, draftReady, type NewAccountDraft } from '../AccountTargetPicker';

interface Props {
  /** 'add': the "Link a brokerage" source inside Add holdings: connect, and place
   *  linked accounts that feed nothing yet. 'connections': the Connections card:
   *  sync, reconnect, unlink, remove (#378). */
  view: 'add' | 'connections';
  linking: Linking;
  linked: LinkedState;
  portfolioId: string | null;
  accounts: Account[];
  /** Stored manual rows. */
  positions: Position[];
  /** Accounts showing their synced set. */
  synced: ReadonlySet<string>;
  autoSync: boolean;
  setAutoSync: (on: boolean) => void;
  /** Remove manual rows an incomplete sync replaced. */
  removeOldRows: (accountId: string) => void;
  now?: number;
}

export function LinkedAccountsCard({
  view, linking, linked, portfolioId, accounts, positions, synced, autoSync, setAutoSync, removeOldRows, now = Date.now(),
}: Props) {
  // Until linked data loads, what feeds what isn't known, so nothing can be changed.
  const ready = linked.status === 'ready' && linking.busy === null;
  const mappedTo = new Map((linked.data?.accounts ?? []).map(a => [a.id, a.accountId]));
  const accountOf = (id: string) => accounts.find(a => a.id === mappedTo.get(id)) ?? null;
  const sources = (accountId: string) => [...mappedTo].filter(([, to]) => to === accountId).map(([id]) => id);
  const labels = new Map((linked.data?.accounts ?? []).map(a => [a.id, accountLabel(a)]));
  const labelOf = (linkedId: string) => labels.get(linkedId) ?? 'a linked account';
  const blockProps = (c: Connection): BlockProps => ({
    connection: c,
    accounts: linking.accounts.filter(a => a.loginId === c.id),
    allAccounts: accounts,
    linking, ready, portfolioId, synced, positions, now, accountOf, sources, labelOf, removeOldRows,
  });
  const message = linking.message && (
    <p role="status" className={`m-0 text-[12.5px] ${linking.message.tone === 'warn' ? 'text-warn' : 'text-ok'}`}>
      {linking.message.text}
    </p>
  );
  // Signed-in storage is stated plainly, connected or not (#337).
  const storage = (
    <p className="m-0 text-[12px] text-muted-1">
      What linking reads (accounts, positions and balances) is stored on Drift&rsquo;s servers.
    </p>
  );

  if (view === 'add') {
    // Linked accounts that feed nothing in this portfolio yet, and aren't used in another.
    const unplaced = linking.connections.flatMap(c => linking.accounts
      .filter(a => a.loginId === c.id && accountOf(a.id) === null && !usedElsewhere(a, portfolioId))
      .map(a => ({ c, a })));
    return (
      <div className="flex flex-col gap-3 text-[13px] text-brand-ink">
        {/* With connections, the Connections card carries the status message. */}
        {linking.connections.length === 0 && message}
        <p className="m-0 text-muted-1">
          Connect a brokerage to read its positions (read-only, through SnapTrade). Drift never sees your brokerage
          password and can&rsquo;t trade.
        </p>
        <div>
          <button type="button" className={btnPrimaryCompact} disabled={linking.busy !== null} onClick={() => { void linking.connect(); }}>
            {linking.busy === 'connect' ? 'Opening…' : 'Connect a brokerage'}
          </button>
        </div>
        {unplaced.length > 0 && (
          <section className="border border-line rounded-lg overflow-hidden" aria-label="Linked accounts to place">
            <div className="px-3 py-2 border-b border-line-3 font-mono text-[10px] tracking-[.06em] uppercase text-muted-3">
              Linked accounts to place · {unplaced.length}
            </div>
            {unplaced.map(({ c, a }) => (
              <div key={a.id} className="px-3 py-2 border-b border-line-3 last:border-b-0 flex flex-col gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{accountLabel(a)}</span>
                  <span className={`text-[12px] ${isStale(a.lastSyncedAt, now) ? 'text-warn' : 'text-muted-2'}`}>{syncedText(a.lastSyncedAt, now)}</span>
                </div>
                <MapForm {...blockProps(c)} account={a} />
              </div>
            ))}
          </section>
        )}
        {linking.connections.length > 0 && unplaced.length === 0 && (
          <p className="m-0 text-[12.5px] text-muted-1">
            Every linked account is placed. Sync, reconnect and unlink them under Connections below.
          </p>
        )}
        {storage}
      </div>
    );
  }

  if (linking.connections.length === 0) return null;
  return (
    <Card
      title={`Connections · ${linking.connections.length}`}
      meta="Linked brokerages"
      action={(
        <button type="button" className={btnGhostCompact} disabled={linking.busy !== null} onClick={() => { void linking.sync(); }}>
          {linking.busy === 'sync' ? 'Syncing…' : 'Sync now'}
        </button>
      )}
    >
      <div className="px-4 py-3.5 flex flex-col gap-3 text-[13px] text-brand-ink">
        {message}
        {linking.connections.map(c => <ConnectionBlock key={c.id} {...blockProps(c)} />)}
        {linking.connections.length > 0 && (
          <label className="flex items-center gap-2 text-[12.5px] text-muted-1">
            <input type="checkbox" checked={autoSync} onChange={e => setAutoSync(e.target.checked)} />
            Sync automatically when you open Drift. When off, Drift syncs only when you press Sync now or connect a brokerage.
          </label>
        )}
        {storage}
      </div>
    </Card>
  );
}

/** Assigned to a different portfolio than the one on screen. */
const usedElsewhere = (a: OwnAccount, portfolioId: string | null) =>
  a.portfolioId !== null && a.portfolioId !== portfolioId;

interface BlockProps {
  connection: Connection;
  accounts: OwnAccount[];
  allAccounts: Account[];
  linking: Linking;
  ready: boolean;
  portfolioId: string | null;
  synced: ReadonlySet<string>;
  positions: Position[];
  now: number;
  accountOf: (linkedId: string) => Account | null;
  /** Linked accounts feeding a Drift account. */
  sources: (accountId: string) => string[];
  /** A linked account's label, whoever linked it. */
  labelOf: (linkedId: string) => string;
  removeOldRows: (accountId: string) => void;
}

function ConnectionBlock(p: BlockProps) {
  const { connection: c, linking } = p;
  const [removing, setRemoving] = useState(false);
  const fed = [...new Set(p.accounts.map(a => p.accountOf(a.id)).filter((x): x is Account => x !== null))];
  // Accounts that another connection feeds too stay linked to it.
  const ours = new Set(p.accounts.map(a => a.id));
  const shared = fed.filter(f => p.sources(f.id).some(id => !ours.has(id)));
  const remove = async (mode: UnlinkMode) => {
    if (await linking.remove(c.id, fed.map(a => a.id), mode)) setRemoving(false);
  };
  return (
    <section className="border border-line rounded-lg overflow-hidden" aria-label={c.institution}>
      <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-line-3">
        <span className="font-semibold">{c.institution}</span>
        {c.status === 'needs_reauth' && <StatusChip tone="warn">Needs re-authentication</StatusChip>}
        {c.status === 'error' && <StatusChip tone="warn">Not found at SnapTrade</StatusChip>}
        <span className="ml-auto flex items-center gap-2">
          {c.status !== 'ok' && (
            <button type="button" className={btnPrimaryCompact} disabled={linking.busy !== null} onClick={() => { void linking.connect(c.id); }}>Reconnect</button>
          )}
          <button type="button" className={btnDestructiveQuiet} disabled={!p.ready} onClick={() => setRemoving(true)}>Remove</button>
        </span>
      </div>
      {removing && (
        <UnlinkChoice
          text={`Remove ${c.institution}? Drift loses access to it and deletes its synced holdings.${
            fed.length > 0 ? ` It feeds ${fed.map(a => a.name).join(', ')}.` : ''
          }${
            shared.length > 0 ? ` ${shared.map(a => a.name).join(', ')} also ${shared.length === 1 ? 'gets' : 'get'} positions from another connection, so ${shared.length === 1 ? 'it stays' : 'they stay'} linked to that one, without this one's holdings.` : ''
          } Wait up to a day before linking the same brokerage again.`}
          hasAccounts={fed.length > shared.length}
          disabled={!p.ready}
          onChoose={mode => { void remove(mode); }}
          onCancel={() => setRemoving(false)}
        />
      )}
      {p.accounts.length === 0 && <p className="m-0 px-3 py-2 text-muted-1 text-[12.5px]">No accounts read yet. Sync to look again.</p>}
      {p.accounts.map(a => <AccountRow key={a.id} {...p} account={a} />)}
    </section>
  );
}

function AccountRow(p: BlockProps & { account: OwnAccount }) {
  const { account: a, linking, ready } = p;
  const target = p.accountOf(a.id);
  const [unlinking, setUnlinking] = useState(false);
  const read = a.lastSyncedAt !== null;
  const elsewhere = usedElsewhere(a, p.portfolioId);
  const oldRows = target && p.synced.has(target.id) ? p.positions.filter(x => x.accountId === target.id).length : 0;
  // Unlinking a Drift account unlinks every linked account feeding it: name them all (#317).
  const feeders = target ? p.sources(target.id) : [];
  const unlinkText = !target ? ''
    : feeders.length > 1
      ? `Unlink ${target.name}? All ${feeders.length} linked accounts feeding it stop syncing into it: ${feeders.map(p.labelOf).join(', ')}. Their connections stay.`
      : `Unlink ${target.name}? It stops syncing. The connection to ${p.connection.institution} stays.`;
  return (
    <div className="px-3 py-2 border-b border-line-3 last:border-b-0 flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{accountLabel({ ...a, institution: '' }) || a.institution}</span>
        {target && <span className="text-muted-1">→ {target.name}</span>}
        {target && read && (p.synced.has(target.id)
          ? <StatusChip tone="ok">Synced</StatusChip>
          : <StatusChip tone="info">Your positions are newer</StatusChip>)}
        {read && !a.holdingsComplete && <StatusChip tone="warn">Incomplete</StatusChip>}
        <span className={`text-[12px] ${isStale(a.lastSyncedAt, p.now) ? 'text-warn' : 'text-muted-2'}`}>{syncedText(a.lastSyncedAt, p.now)}</span>
        {target && (
          <button type="button" className={`${btnGhostCompact} ml-auto`} disabled={!ready} onClick={() => setUnlinking(true)}>Unlink</button>
        )}
      </div>
      {read && !a.holdingsComplete && (
        <p className="m-0 text-[12px] text-muted-1">Something in this account isn&rsquo;t supported or couldn&rsquo;t be told apart, so its total may be off.</p>
      )}
      {target && oldRows > 0 && (
        <p className="m-0 text-[12px] text-muted-1 flex flex-wrap items-center gap-2">
          <span>
            {oldRows} older row{oldRows === 1 ? '' : 's'} you entered for {target.name} {oldRows === 1 ? 'is' : 'are'} hidden.
            The sync may have left something out, so check before removing {oldRows === 1 ? 'it' : 'them'}.
          </span>
          <button type="button" className={btnGhostCompact} disabled={!ready} onClick={() => p.removeOldRows(target.id)}>Remove older rows</button>
        </p>
      )}
      {elsewhere && <p className="m-0 text-[12px] text-muted-1">Used in another portfolio.</p>}
      {!target && !elsewhere && (
        <p className="m-0 text-[12px] text-muted-1">
          Not used in this portfolio yet. Place it under Add holdings, in Link a brokerage.
        </p>
      )}
      {unlinking && target && (
        <UnlinkChoice
          text={unlinkText}
          hasAccounts
          disabled={!ready}
          onChoose={mode => { void linking.unlink([target.id], mode).then(ok => { if (ok) setUnlinking(false); }); }}
          onCancel={() => setUnlinking(false)}
        />
      )}
    </div>
  );
}

function UnlinkChoice({ text, hasAccounts, disabled, onChoose, onCancel }: {
  text: string; hasAccounts: boolean; disabled: boolean;
  onChoose: (mode: UnlinkMode) => void; onCancel: () => void;
}) {
  return (
    <div role="group" aria-label="Confirm" className="px-3 py-2.5 bg-warn-bg flex flex-col gap-2 text-[12.5px]">
      <p className="m-0">{text}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={btnPrimaryCompact} disabled={disabled} onClick={() => onChoose('keep')}>
          {hasAccounts ? 'Unlink, keep last snapshot' : 'Remove connection'}
        </button>
        {hasAccounts && (
          <button type="button" className={btnDestructiveQuiet} disabled={disabled} onClick={() => onChoose('remove')}>Unlink and remove account</button>
        )}
        <button type="button" className={btnGhostCompact} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

function MapForm(p: BlockProps & { account: OwnAccount }) {
  const { account: a, linking, ready } = p;
  const [choice, setChoice] = useState('');
  const [draft, setDraft] = useState<NewAccountDraft>(() => ({
    id: crypto.randomUUID(), name: a.name ?? a.institution, type: suggestedType(a) ?? '',
  }));
  const rows = p.positions.filter(x => x.accountId === choice).length;

  if (a.lastSyncedAt === null) {
    return <p className="m-0 text-[12px] text-muted-1">It can&rsquo;t be used until it has been read. A new connection can take a few minutes: sync again then.</p>;
  }
  const target: MapTarget | null = choice === NEW_ACCOUNT
    ? (draftReady(draft) ? { kind: 'new', accountId: draft.id, name: draft.name.trim(), institution: a.institution, type: draft.type } : null)
    : choice ? { kind: 'existing', accountId: choice } : null;
  const targetName = p.allAccounts.find(x => x.id === choice)?.name ?? 'this account';
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <AccountTargetPicker
          label={accountLabel(a)}
          value={choice}
          onChange={setChoice}
          accounts={p.allAccounts}
          canCreate
          draft={draft}
          onDraftChange={setDraft}
        />
        {choice !== '' && (
          <button type="button" className={btnPrimaryCompact} disabled={!ready || !target} onClick={() => { if (target) void linking.use(a, target); }}>
            {rows > 0 ? 'Replace positions and link' : 'Link'}
          </button>
        )}
        {choice === '' && a.portfolioId !== null && (
          <button type="button" className={btnGhostCompact} disabled={!ready} onClick={() => { void linking.stopUsing(a.id); }}>Don&rsquo;t use</button>
        )}
      </div>
      {rows > 0 && (
        <p className="m-0 text-[12px] text-warn">
          Replaces {rows} position{rows === 1 ? '' : 's'} in {targetName} with the synced positions, even if {rows === 1 ? 'it is' : 'they are'} newer. Locks are kept, and a backup is kept in this browser.
        </p>
      )}
    </div>
  );
}
