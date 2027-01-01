import { Fragment, useRef, useState, useEffect, type ReactNode } from 'react';
import type { Account, AccountType, AssetClass, Position } from '../engine/types';
import { parseSchwabMultiCsv } from '../ingest/adapters/schwab';
import { parseFidelityMultiCsv } from '../ingest/adapters/fidelity';
import { parseVanguardMultiCsv } from '../ingest/adapters/vanguard';
import { parseMerrillMultiCsv } from '../ingest/adapters/merrill';
import { parseEtradeCsv } from '../ingest/adapters/etrade';
import { detectFormat } from '../ingest/detect';
import type { CsvParseResult, MultiAccountResult } from '../ingest/csv';
import { buildNewAccount, institutionForFormat, suggestAccountType } from '../ingest/newAccount';
import { parseEmpowerCsv, parseEmpowerTotals, SUPPORTED_EMPOWER_CLASSES } from '../ingest/adapters/empower';
import { AC_LABEL, ACCT_TYPE_COLOR, ACCT_TYPE_LABEL, ACCOUNT_SERIES_COLORS, fmtPrice, fmtUsd } from './fmt';
import { PieChart } from './PieChart';
import { HelpBox, HelpDef, HelpSection } from './HelpBox';
import { IconLock, IconLockOpen, IconX, IconPencil, IconUpload } from './icons';
import { accountFreshness, formatRelativeUpdate, isLagging, positionFreshness } from '../ingest/freshness';
import { combineSameTicker } from '../ingest/compose';
import { Card, StatusChip } from './card';
import { NEW_ACCOUNT, draftReady, type NewAccountDraft } from './AccountTargetPicker';
import { btnPrimaryCompact, btnGhostCompact } from './buttons';
import { segmentedTrackStyle, segmentStyle } from './segmented';

// A broker CSV format. These are auto-detected from the file's contents
// (detectFormat) and can also be picked manually from the Format dropdown.
type FileFormat = 'schwab' | 'fidelity' | 'vanguard' | 'etrade' | 'merrill' | 'empower';

// How the user brings holdings in (#378): a linked brokerage (signed in, where
// linking is available), a broker file (the common path), per-class dollar
// totals ("Class totals", the Empower-derived synthetic-ticker path), or typing
// rows by hand. Chosen via the Add holdings segmented control.
type InputMethod = 'link' | 'file' | 'empower-totals' | 'manual';

interface Props {
  accounts: Account[];
  positions: Position[];
  /** False: not applied yet (a question is open); `onApplied` runs if it is. */
  setPositions: (p: Position[], onApplied?: () => void) => boolean | void;
  /** Adds accounts created in the import review step. Absent: import can only
   *  go into accounts that already exist. */
  addAccounts?: (created: Account[]) => void;
}

const FORMAT_META: { id: FileFormat; label: string; hint: string }[] = [
  { id: 'schwab',   label: 'Schwab',      hint: 'Accounts → Positions tab → Export (single account or All-Accounts)' },
  { id: 'fidelity', label: 'Fidelity',    hint: 'Accounts & Trade → Portfolio → Download (CSV)' },
  { id: 'vanguard', label: 'Vanguard',    hint: 'My Accounts → Transaction History → Download → CSV (brokerage holdings)' },
  { id: 'etrade',   label: 'E*TRADE',     hint: 'Portfolios → Positions tab → Download; choose Collapsed View + All Positions' },
  { id: 'merrill',  label: 'Merrill Edge',hint: 'Accounts → Holdings → expand lot detail → Export as .CSV' },
  { id: 'empower',  label: 'Empower',     hint: 'Copy your "My Investments" table and save as CSV' },
];

const METHOD_META: { id: InputMethod; label: string }[] = [
  { id: 'link',           label: 'Link a brokerage' },
  { id: 'file',           label: 'Import from file' },
  { id: 'empower-totals', label: 'Class totals' },
  { id: 'manual',         label: 'Manual entry' },
];

// Formats whose export can carry several accounts in one file — they share the
// discover-then-map flow. Each maps a file's text to a MultiAccountResult.
const MULTI_PARSERS: Partial<Record<FileFormat, (text: string) => MultiAccountResult>> = {
  schwab:   parseSchwabMultiCsv,
  fidelity: parseFidelityMultiCsv,
  vanguard: parseVanguardMultiCsv,
  merrill:  parseMerrillMultiCsv,
};

// Single-account CSV formats: text + accountId → positions.
const SINGLE_PARSERS: Partial<Record<FileFormat, (text: string, accountId: string) => CsvParseResult>> = {
  etrade:  parseEtradeCsv,
  empower: parseEmpowerCsv,
};

const NEW = NEW_ACCOUNT;
/** Review step: ticked for import, with no account chosen for it yet. */
const CHOOSE = '__choose__';
const reviewField = 'w-full border rounded-lg px-2.5 py-1.5 text-sm bg-white min-w-0';
/** One account's worth of positions found in an import file. */
interface ImportGroup {
  key: string;
  /** The file's name for the account, or a stand-in when it has none. */
  label: string;
  /** Account number as the file shows it, when that isn't already the label. */
  number?: string;
  positions: Position[];
}


// Colours assigned round-robin to accounts in the order they appear — the
// brand-derived series palette (#194 kit), not bright Tailwind defaults.
const ACCOUNT_COLORS = ACCOUNT_SERIES_COLORS;

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Pre-upload guess of the file format from the account's institution name. This
 * just seeds the Format dropdown before a file is chosen; once a file is loaded,
 * detectFormat() reads the file's contents and overrides this. Unknown
 * institutions fall back to the first format (detection corrects it on upload).
 */
function defaultFormat(institution: string): FileFormat {
  const i = institution.toLowerCase();
  if (i.includes('schwab'))   return 'schwab';
  if (i.includes('fidelity')) return 'fidelity';
  if (i.includes('vanguard')) return 'vanguard';
  if (i.includes('etrade') || i.includes('e*trade') || i.includes('e-trade')) return 'etrade';
  if (i.includes('merrill'))  return 'merrill';
  if (i.includes('empower'))  return 'empower';
  return 'schwab';
}

function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = e => resolve(e.target?.result as string);
    reader.onerror = () => reject(new Error('File read failed'));
    reader.readAsText(file);
  });
}

function mergePositions(existing: Position[], incoming: Position[], accountId: string): Position[] {
  return [...existing.filter(p => p.accountId !== accountId), ...incoming];
}

const plural = (n: number, word: string) => `${n} ${word}${n !== 1 ? 's' : ''}`;

/** The file's name for an account points at a different account type than `account` has. */
function typeDisagrees(label: string, account: Account): boolean {
  const guess = suggestAccountType(label);
  return guess !== null && guess !== account.type;
}

// What confirming an import does to one account: an import replaces every row
// the account has (#304), so say so before the user confirms.
function replaceSummary(existing: number, incoming: number, accountName: string): string {
  return existing > 0
    ? `Replaces ${plural(existing, 'position')} in ${accountName} with ${incoming}.`
    : `Adds ${plural(incoming, 'position')} to ${accountName}.`;
}

// ── EditableCell ──────────────────────────────────────────────────────────────

interface EditableCellProps {
  value: string;
  onCommit: (newValue: string) => void;
  type?: 'text' | 'number';
  align?: 'left' | 'right';
  uppercase?: boolean;
  /** Formats `value` for display mode. */
  display?: (raw: string) => ReactNode;
  placeholder?: string;
  /** Extra classes for the display container. */
  className?: string;
}

function EditableCell({
  value, onCommit, type = 'text', align = 'left', uppercase, display, placeholder, className,
}: EditableCellProps) {
  const [editing, setEditing] = useState(false);
  const [draft,   setDraft]   = useState(value);

  useEffect(() => { if (!editing) setDraft(value); }, [value, editing]);

  function commit() {
    setEditing(false);
    if (draft !== value) onCommit(draft);
  }
  function cancel() {
    setEditing(false);
    setDraft(value);
  }

  const alignCls = align === 'right' ? 'text-right' : 'text-left';

  if (editing) {
    return (
      <input
        type={type}
        autoFocus
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onFocus={e => e.target.select()}
        onBlur={commit}
        onKeyDown={e => {
          if (e.key === 'Enter') { e.preventDefault(); commit(); }
          else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
        }}
        placeholder={placeholder}
        className={`w-full bg-white border border-brand-300 rounded px-1 py-0.5 text-sm outline-none focus:ring-1 focus:ring-brand-400 ${uppercase ? 'uppercase' : ''} ${alignCls}`}
      />
    );
  }
  const rendered = display ? display(value) : (value || <span className="text-gray-300">{placeholder ?? '—'}</span>);
  return (
    <div
      onClick={() => setEditing(true)}
      title="Click to edit"
      className={`cursor-text hover:bg-brand-50 rounded px-1 -mx-1 ${alignCls} ${className ?? ''}`}
    >
      {rendered}
    </div>
  );
}
/** Save through `setPositions`, then run `done` (clear a preview or draft) once it is applied. */
function saveVia(setPositions: Props['setPositions'], next: Position[], done: () => void) {
  if (setPositions(next, done) !== false) done();
}

type PositionDraft = { ticker: string; marketValue: string; price: string };

// Shared add-a-position path (issue #222): manual entry and the per-account
// inline "+ Position" row both build the position here, so either way it gets
// the same validation and a fresh lastUpdatedAt stamp (issue #212) — a newly
// added position must never read as stale. Null when the draft isn't valid.
function withAddedPosition(positions: Position[], targetAccountId: string, row: PositionDraft): Position[] | null {
  const mv = parseFloat(row.marketValue);
  if (!row.ticker.trim() || !targetAccountId || isNaN(mv) || mv <= 0) return null;
  const pos: Position = {
    accountId:   targetAccountId,
    ticker:      row.ticker.trim().toUpperCase(),
    marketValue: mv,
    price:       row.price ? parseFloat(row.price) || undefined : undefined,
    lastUpdatedAt: Date.now(),
  };
  return mergePositions(positions, [
    ...positions.filter(p => p.accountId === targetAccountId && p.ticker !== pos.ticker),
    pos,
  ], targetAccountId);
}

// ── Add holdings ──────────────────────────────────────────────────────────────
// Every way of bringing holdings in, as one choice (#378): link a brokerage
// (signed in, where linking is available), import a file, class totals, or
// manual entry.

interface AddHoldingsProps extends Props {
  /** The "Link a brokerage" source body. Absent: linking isn't offered. */
  linkSource?: ReactNode;
  /** Open on the link source (linked accounts are waiting to be placed). */
  startOnLink?: boolean;
  /** With onToggle: whether the pane is expanded. An import in progress is kept while it is collapsed. */
  open?: boolean;
  /** Makes the pane collapsible from its title. */
  onToggle?: () => void;
  /** A file import was applied (the pane can step aside for the accounts it filled). */
  onImported?: () => void;
}

export function AddHoldings({ accounts, positions, setPositions, addAccounts, linkSource, startOnLink, open = true, onToggle, onImported }: AddHoldingsProps) {
  const firstAccountId = accounts[0]?.id ?? '';
  const [pickedAccountId, setAccountId]   = useState(firstAccountId);
  // Accounts are removed on this same screen (#355), so the remembered choice can
  // name an account that is gone: fall back to the first one rather than save
  // rows under an id nothing owns.
  const accountId = accounts.some(a => a.id === pickedAccountId) ? pickedAccountId : firstAccountId;
  const [method,        setMethod]        = useState<InputMethod>(linkSource && startOnLink ? 'link' : 'file');
  // Linking loads after the first render, so on the way back from the connection
  // portal the link source can arrive late: open it once, when it does.
  const [linkOpened, setLinkOpened] = useState(method === 'link');
  if (startOnLink && linkSource !== undefined && !linkOpened) {
    setLinkOpened(true);
    setMethod('link');
  }
  const [fileFormat,    setFileFormat]    = useState<FileFormat>(() => defaultFormat(accounts[0]?.institution ?? ''));
  // Whether the current fileFormat was set by content detection (vs. a guess or
  // a manual pick) — drives the "Auto-detected" badge.
  const [detected,      setDetected]      = useState(false);
  // Raw text + name of the loaded file, kept so changing the Format dropdown can
  // re-parse the same file without re-uploading.
  const [fileText,      setFileText]      = useState<string | null>(null);
  const [fileName,      setFileName]      = useState<string | null>(null);
  const [parseErrors,   setParseErrors]   = useState<string[]>([]);
  const [manualRow,     setManualRow]     = useState({ ticker: '', marketValue: '', price: '' });
  const [empowerTotals, setEmpowerTotals] = useState<Partial<Record<AssetClass, string>>>({});
  // Review step (issue #354): the accounts found in the loaded file, where each
  // one goes (an account id, NEW, CHOOSE while ticked with no target yet, or ''
  // when it is not imported), and the new-account drafts.
  const [groups,  setGroups]  = useState<ImportGroup[] | null>(null);
  const [chosenMapping, setMapping] = useState<Record<string, string>>({});
  // A file account mapped to an account that has since been removed needs a new choice.
  const mapping = Object.fromEntries(Object.entries(chosenMapping).map(([key, id]) =>
    [key, id === '' || id === NEW || id === CHOOSE || accounts.some(a => a.id === id) ? id : CHOOSE]));
  const [drafts,  setDrafts]  = useState<Record<string, NewAccountDraft>>({});
  const canCreate = addAccounts !== undefined;
  // The combination the user has agreed to, as a signature of the mapping (#234).
  const [combineAgreed, setCombineAgreed] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  // Clear any in-progress import (review step, loaded file, errors).
  function resetImport() {
    setGroups(null);
    setMapping({}); setDrafts({}); setCombineAgreed('');
    setParseErrors([]);
    setFileText(null);
    setFileName(null);
    setDetected(false);
  }

  // When the selected account changes, re-seed the format guess. A loaded file
  // is left alone: its accounts are chosen in the review step, and the selection
  // also changes when that step creates the first account (issue #354).
  useEffect(() => {
    const acct = accounts.find(a => a.id === accountId);
    if (acct && fileText === null) setFileFormat(defaultFormat(acct.institution));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- must re-seed only when the selected account changes, not when the accounts list is edited or a file loads
  }, [accountId]);

  // Seed the format guess when the first account appears.
  useEffect(() => {
    if (!pickedAccountId && accounts.length > 0) {
      setFileFormat(defaultFormat(accounts[0].institution));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only picks a default when the accounts list changes; reacting to accountId would re-select after the user clears it
  }, [accounts]);

  // Parse already-read CSV text with a specific format into the review step:
  // one group per account found in the file (a single-account format yields one
  // group), each defaulted to an existing account, a new one, or skip (#354).
  function parseText(fmt: FileFormat, text: string) {
    const formatLabel = FORMAT_META.find(m => m.id === fmt)?.label ?? 'Imported';
    const multiParser = MULTI_PARSERS[fmt];
    let found: ImportGroup[];
    let errors: string[];
    if (multiParser) {
      const result = multiParser(text);
      errors = result.errors;
      found = result.discovered.map(d => ({
        key: d.accountNumber,
        label: d.accountName || d.accountNumber,
        number: d.accountName && d.accountName !== d.accountNumber ? d.accountNumber : undefined,
        positions: result.positionsByNumber[d.accountNumber] ?? [],
      }));
    } else {
      // Single-account CSV formats (E*TRADE, Empower) carry no account name. The
      // account is chosen in the review step; the parser only needs a non-empty id.
      const singleParser = SINGLE_PARSERS[fmt] ?? parseEmpowerCsv;
      const result = singleParser(text, 'import');
      errors = result.errors;
      found = [{ key: 'file', label: `${formatLabel} account`, positions: result.positions }];
    }
    setCombineAgreed('');
    if (found.every(g => g.positions.length === 0)) {
      // Nothing to import: a review step could only empty an account (#304).
      setParseErrors([
        ...errors,
        'No positions found in this file, so there is nothing to import. Check the format, or export the file again.',
      ]);
      setGroups(null);
      return;
    }

    const institution = institutionForFormat(fmt);
    const sameInstitution = accounts.filter(a => a.institution === institution);
    const initMapping: Record<string, string> = {};
    const initDrafts: Record<string, NewAccountDraft> = {};
    for (const g of found) {
      initDrafts[g.key] = { id: crypto.randomUUID(), name: g.label, type: suggestAccountType(g.label) ?? '' };
      // An account with nothing to import is never pre-selected: mapping it
      // would empty the target account (#304).
      if (g.positions.length === 0) { initMapping[g.key] = ''; continue; }
      // Auto-match by name similarity so common cases need no manual selection.
      const nameLower = g.label.toLowerCase();
      // An account with exactly this name wins over looser matches: re-importing
      // a file finds the accounts it created, even when one name contains another.
      const exact = accounts.filter(a => a.name.trim().toLowerCase() === nameLower);
      const matches = exact.length > 0 ? exact : accounts.filter(a => {
        const n = a.name.trim().toLowerCase();
        return n !== '' && (n.includes(nameLower) || nameLower.includes(n));
      });
      if (matches.length === 1) {
        // Only an unambiguous name match is pre-selected (#234).
        initMapping[g.key] = matches[0].id;
      } else if (matches.length > 1) {
        initMapping[g.key] = CHOOSE;
      } else if (found.length === 1 && sameInstitution.length === 1 && !typeDisagrees(g.label, sameInstitution[0])) {
        // A lone account in the file and a lone account at that institution:
        // almost certainly a re-import of the same account, unless the file's
        // name says it is another kind of account.
        initMapping[g.key] = sameInstitution[0].id;
      } else {
        // Offer to create one (#354) only when there is no account at this
        // institution yet. Where there is, this may be one of them under the
        // broker's name for it, and a default of "new" would duplicate it in
        // one click: the user chooses.
        initMapping[g.key] = canCreate && sameInstitution.length === 0 ? NEW : CHOOSE;
      }
    }
    // Two file accounts may feed one app account (they are combined, #234),
    // but only by the user's choice: leave every contested auto-match blank.
    const picked = Object.values(initMapping).filter(id => id && id !== NEW && id !== CHOOSE);
    for (const [key, id] of Object.entries(initMapping)) {
      if (id && id !== NEW && id !== CHOOSE && picked.indexOf(id) !== picked.lastIndexOf(id)) initMapping[key] = CHOOSE;
    }
    setParseErrors(errors);
    setGroups(found);
    setMapping(initMapping);
    setDrafts(initDrafts);
  }

  // Shared file-ingest path for both the <input> picker and drag-drop.
  async function ingestFile(file: File) {
    const text = await readFile(file);
    setFileText(text);
    setFileName(file.name);

    // Detect the format from the file's contents; fall back to the current
    // dropdown selection when nothing matches.
    const det = detectFormat(text);
    const fmt = det ?? fileFormat;
    setFileFormat(fmt);
    setDetected(det !== null);
    parseText(fmt, text);
  }

  async function handleFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    await ingestFile(file);
    e.target.value = '';
  }

  // Drag-drop onto the dashed drop zone — same ingest path as the picker.
  async function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file) await ingestFile(file);
  }

  // Manual Format override from the dropdown. Re-parses the loaded file (if any)
  // with the chosen format so a wrong auto-detection is one click to correct.
  function changeFormat(fmt: FileFormat) {
    setFileFormat(fmt);
    setDetected(false);
    if (fileText) {
      parseText(fmt, fileText);
    } else {
      setGroups(null);
      setParseErrors([]);
      setMapping({}); setDrafts({}); setCombineAgreed('');
    }
  }

  // Switch input method (file / class totals / manual), clearing any
  // in-progress file import.
  function changeMethod(m: InputMethod) {
    setMethod(m);
    resetImport();
  }

  /** Save, then `done` (clear the preview or draft) once it is applied. */
  function save(next: Position[], done: () => void) {
    if (setPositions(next, done) !== false) done();
  }

  const listNames = (names: string[]) =>
    names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

  // ── Import confirm guards ─────────────────────────────────────────────────
  const countIn = (id: string) => positions.filter(p => p.accountId === id).length;
  const mappedGroups = (groups ?? []).filter(g => mapping[g.key] && mapping[g.key] !== CHOOSE);
  // Ticked for import, but the account it goes into has not been chosen.
  const unchosen = new Set((groups ?? []).filter(g => mapping[g.key] === CHOOSE).map(g => g.key));
  // With no accounts yet, every imported account is a new one: no destination to pick.
  const showTarget = accounts.length > 0 || !canCreate;
  const tick = (key: string, on: boolean) =>
    setMapping({ ...mapping, [key]: !on ? '' : canCreate && accounts.length === 0 ? NEW : CHOOSE });
  // A file account with no positions, mapped to an app account, would only
  // empty that account (#304); mapped to a new one, it would create an empty account.
  const emptyMapped = new Set(mappedGroups.filter(g => g.positions.length === 0).map(g => g.key));
  // Where a mapped group lands: the chosen account, or its draft's fixed id.
  const targetIdOf = (g: ImportGroup) => (mapping[g.key] === NEW ? drafts[g.key]?.id ?? '' : mapping[g.key]);
  const targetName = (id: string) =>
    accounts.find(a => a.id === id)?.name
    ?? (Object.values(drafts).find(d => d.id === id)?.name.trim() || 'the new account');

  // What the import writes to each target account. Several file accounts mapped
  // to one account are combined, same-ticker rows summed — the rule linked
  // accounts already follow (#234) — instead of the last one replacing the rest.
  const importTargets = new Map<string, { from: ImportGroup[]; rows: Position[] }>();
  for (const g of mappedGroups) {
    const id = targetIdOf(g);
    const t = importTargets.get(id) ?? { from: [], rows: [] };
    t.from.push(g);
    t.rows.push(...g.positions.map(p => ({ ...p, accountId: id })));
    importTargets.set(id, t);
  }
  for (const t of importTargets.values()) t.rows = combineSameTicker(t.rows);

  // Combining is allowed but must be meant (#234): two accounts in one file are
  // usually separate accounts (a taxable account and an IRA), and merging them
  // puts both under one account type. The agreement is tied to the exact
  // mapping, so changing any shared choice asks again.
  const sharedTargets = [...importTargets].filter(([, t]) => t.from.length > 1);
  const combineSignature = sharedTargets
    .map(([id, t]) => `${id}:${t.from.map(g => g.key).join(',')}`)
    .join('|');
  const combineUnconfirmed = sharedTargets.length > 0 && combineAgreed !== combineSignature;
  // A new account needs a name and a type the user has seen (#354).
  const draftsIncomplete = mappedGroups.some(g =>
    mapping[g.key] === NEW && !draftReady(drafts[g.key]));
  // A new account may not take the name of an account that exists, or of another
  // new one: two accounts with one name can't be told apart anywhere else.
  const nameKey = (name: string | undefined) => (name ?? '').trim().toLowerCase();
  const newNames = mappedGroups.filter(g => mapping[g.key] === NEW).map(g => nameKey(drafts[g.key]?.name));
  const nameTaken = new Set(mappedGroups.filter(g => {
    const n = nameKey(drafts[g.key]?.name);
    return mapping[g.key] === NEW && n !== ''
      && (accounts.some(a => nameKey(a.name) === n) || newNames.indexOf(n) !== newNames.lastIndexOf(n));
  }).map(g => g.key));
  const importBlocked = mappedGroups.length === 0 || unchosen.size > 0 || emptyMapped.size > 0 || combineUnconfirmed
    || draftsIncomplete || nameTaken.size > 0;

  function confirmImport() {
    if (!groups || importBlocked) return;
    // One Date.now() for the whole import (issue #212) — every row in this
    // confirm gets the same stamp, so a fresh import never self-flags as
    // "lagging" (see isLagging) and doubles as an import-success confirmation
    // via the account's "Updated just now" freshness reading.
    const stampedAt = Date.now();
    const created: Account[] = [];
    for (const g of mappedGroups) {
      const d = drafts[g.key];
      if (mapping[g.key] !== NEW || !d || !d.type || accounts.some(a => a.id === d.id)) continue;
      created.push(buildNewAccount({
        id: d.id, name: d.name, institution: institutionForFormat(fileFormat), type: d.type,
      }));
    }
    let updated = positions;
    for (const [appId, { rows }] of importTargets) {
      updated = mergePositions(updated, rows.map(p => ({ ...p, lastUpdatedAt: stampedAt })), appId);
    }
    // The accounts are created only once the positions are accepted. If the save
    // stops to ask a question and the answer is no, nothing is left behind, and a
    // later confirm builds the accounts from the drafts as they are then.
    save(updated, () => {
      if (created.length > 0) addAccounts?.(created);
      resetImport();
      onImported?.();
    });
  }

  function addManualRow() {
    const next = withAddedPosition(positions, accountId, manualRow);
    if (next) save(next, () => setManualRow({ ticker: '', marketValue: '', price: '' }));
  }

  function loadEmpowerTotals() {
    if (!accountId) return;
    const numericTotals: Partial<Record<AssetClass, number>> = {};
    for (const ac of SUPPORTED_EMPOWER_CLASSES) {
      const v = parseFloat(empowerTotals[ac] ?? '');
      if (!isNaN(v) && v > 0) numericTotals[ac] = v;
    }
    const stampedAt = Date.now();
    const incoming = parseEmpowerTotals(accountId, numericTotals).map(p => ({ ...p, lastUpdatedAt: stampedAt }));
    save(mergePositions(positions, incoming, accountId), () => setEmpowerTotals({}));
  }

  const formatHint = FORMAT_META.find(m => m.id === fileFormat)?.hint ?? '';

  if (accounts.length === 0 && !canCreate) {
    return (
      <div className="flex flex-col gap-4">
        <p className="text-sm text-warn bg-warn-bg border border-warn-banner-border rounded-lg px-4 py-3">
          Add at least one account before importing positions.
        </p>
      </div>
    );
  }

  const methods = METHOD_META.filter(m => m.id !== 'link' || linkSource !== undefined);

  return (
    <>



      {/* ── SOURCE card ─────────────────────────────────────────────────────── */}
      <Card title="Add holdings" meta="Every way to bring your holdings in" open={open} onToggle={onToggle}>
        <div className="px-4 py-3.5 flex flex-col gap-3">
          {/* max-w-full + overflow-x-auto so on narrow viewports the track scrolls
              horizontally instead of shrinking segments and wrapping their labels. */}
          <div className="self-start max-w-full overflow-x-auto">
            <div style={segmentedTrackStyle} role="tablist" aria-label="Holdings source" className="w-max">
              {methods.map(m => (
                <button
                  key={m.id}
                  type="button"
                  role="tab"
                  aria-selected={method === m.id}
                  onClick={() => changeMethod(m.id)}
                  style={segmentStyle(method === m.id)}
                  className="text-[11.5px] font-medium whitespace-nowrap"
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          {method === 'link' && linkSource}

          <div className="flex gap-5 items-end flex-wrap">
            {/* Into account (class totals and manual entry; a file picks its
                accounts in the review step) */}
            {(method === 'empower-totals' || method === 'manual') && accounts.length > 0 && (
              <label className="flex flex-col gap-1.5">
                <span className="font-mono text-[9.5px] tracking-[.12em] uppercase text-muted-3">Into account</span>
                <select
                  value={accountId}
                  onChange={e => setAccountId(e.target.value)}
                  aria-label="Import into account"
                  className="border border-line rounded-lg px-3 py-[7px] text-[13px] text-brand-ink font-medium bg-paper"
                >
                  {accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              </label>
            )}

            {/* Format (file method only) */}
            {method === 'file' && (
              <label className="flex flex-col gap-1.5">
                <span className="font-mono text-[9.5px] tracking-[.12em] uppercase text-muted-3">Format</span>
                <span className="flex items-center gap-2">
                  <select
                    value={fileFormat}
                    onChange={e => changeFormat(e.target.value as FileFormat)}
                    aria-label="File format"
                    className="border border-line rounded-lg px-3 py-[7px] text-[13px] text-brand-ink font-medium bg-paper"
                  >
                    {FORMAT_META.map(f => (
                      <option key={f.id} value={f.id}>{f.label}</option>
                    ))}
                  </select>
                  {detected && <StatusChip tone="ok">Auto-detected</StatusChip>}
                </span>
              </label>
            )}

            {method === 'file' && (
              <span className="font-mono text-[10.5px] text-muted-3 pb-[9px] flex-1 min-w-[200px]">{formatHint}</span>
            )}
          </div>

          {/* Dashed drop zone wrapping the file picker (file method only) */}
          {method === 'file' && !groups && (
            <div
              // The hidden <input> is a descendant, so its programmatic .click()
              // bubbles back here — ignore that echo or every user click would
              // invoke the picker twice.
              onClick={e => { if (e.target !== fileRef.current) fileRef.current?.click(); }}
              onDragOver={e => { e.preventDefault(); }}
              onDrop={handleDrop}
              role="button"
              tabIndex={0}
              onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileRef.current?.click(); } }}
              className="border-[1.5px] border-dashed border-[#ccd4de] rounded-[10px] p-[22px] flex items-center justify-center gap-2.5 bg-paper cursor-pointer transition-colors hover:border-[#5b96cc] hover:bg-rail-active flex-wrap text-center"
            >
              <input ref={fileRef} type="file" accept=".csv" onChange={handleFile} className="hidden" />
              <IconUpload size={15} className="text-muted-2" />
              <span className="text-[13px] text-muted-1">
                {fileName ? `Loaded ${fileName}` : <>Drop a broker CSV here, or <span className="text-brand-600 font-semibold underline underline-offset-2">browse</span> — we'll detect the format automatically</>}
              </span>
              <span className="font-mono text-[10.5px] text-faint">Schwab · Fidelity · Vanguard · E*TRADE · Merrill · Empower</span>
            </div>
          )}
        </div>
      </Card>

      {open && parseErrors.length > 0 && (
        <div className="bg-danger-bg border border-danger-hover-border rounded-lg p-3 text-sm text-danger space-y-1">
          {parseErrors.map((e, i) => <div key={i}>{e}</div>)}
        </div>
      )}

      {open && (method === 'empower-totals' || method === 'manual') && accounts.length === 0 && (
        <p className="text-sm text-warn bg-warn-bg border border-warn-banner-border rounded-lg px-4 py-3">
          Class totals and manual entry go into an account you've already added. Add one below,
          or import a file to create accounts from it.
        </p>
      )}

      {/* Review step (issue #354): each account found in the file goes into an
          existing account, a new one created on confirm, or nowhere. */}
      {open && groups && (
        <Card title={groups.length === 1
          ? `Review import · ${plural(groups[0].positions.length, 'position')}`
          : `Review import · ${groups.length} accounts found`}>
          <div className="px-4 py-3 space-y-4">
            <p className="text-xs text-muted-1">
              {groups.length === 1
                ? 'Check where these positions go.'
                : `${groups.length} accounts found in the file. Tick the ones to import.`}
              {canCreate && ' New accounts are created when you confirm.'}
            </p>
            <div className="overflow-x-auto">
              <table className="w-full max-w-4xl min-w-[600px] text-sm">
                <thead>
                  <tr className="font-mono text-[10px] tracking-[.06em] uppercase text-muted-3 text-left">
                    <th scope="col" className="font-normal pb-1.5 pr-3 w-14">Import</th>
                    <th scope="col" className="font-normal pb-1.5 pr-3">Account in file</th>
                    {showTarget && <th scope="col" className="font-normal pb-1.5 pr-3 w-52">Import into</th>}
                    <th scope="col" className="font-normal pb-1.5 pr-3 w-60">Account name</th>
                    <th scope="col" className="font-normal pb-1.5 w-44">Account type</th>
                  </tr>
                </thead>
                <tbody>
                  {groups.map(g => {
                    const target = mapping[g.key] ?? '';
                    const draft = drafts[g.key];
                    const on = target !== '';
                    const existing = accounts.find(a => a.id === target);
                    const creating = target === NEW && draft !== undefined && !emptyMapped.has(g.key);
                    const note = emptyMapped.has(g.key)
                      ? { tone: 'text-danger', text: target === NEW
                          ? 'Nothing to import from this account, so there is no account to create. Untick it.'
                          : `Nothing to import from this account. Importing it would empty ${existing?.name}. Untick it.` }
                      : unchosen.has(g.key)
                        ? { tone: 'text-warn', text: 'Choose the account these positions go into.' }
                        : nameTaken.has(g.key)
                          ? { tone: 'text-warn', text: `Another account is already called ${draft?.name.trim()}. If this is that account, choose it under Import into; otherwise give this one a different name.` }
                          : creating && !draft.type
                            ? { tone: 'text-warn', text: 'Choose the account type: it decides which asset classes belong here.' }
                            : null;
                    return (
                      <Fragment key={g.key}>
                        <tr className="border-t border-line-3">
                          <td className="py-2 pr-3 align-middle">
                            <input
                              type="checkbox"
                              checked={on}
                              onChange={e => tick(g.key, e.target.checked)}
                              aria-label={`Import ${g.label}`}
                              className="rounded"
                            />
                          </td>
                          <td className={`py-2 pr-3 align-middle ${on ? '' : 'opacity-50'}`}>
                            <div className="font-medium text-brand-ink">{g.label}</div>
                            <div className="font-mono text-[10.5px] text-muted-3">
                              {[g.number, plural(g.positions.length, 'position')].filter(Boolean).join(' · ')}
                            </div>
                          </td>
                          {showTarget && (
                            <td className="py-2 pr-3 align-middle">
                              {on ? (
                                <select
                                  value={target}
                                  onChange={e => setMapping({ ...mapping, [g.key]: e.target.value })}
                                  aria-label={`Account for ${g.label}`}
                                  className={`${reviewField} ${target === CHOOSE ? 'border-warn-banner-border' : 'border-line'}`}
                                >
                                  <option value={CHOOSE}>Choose an account…</option>
                                  {accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                                  {canCreate && <option value={NEW}>New account</option>}
                                </select>
                              ) : <span className="text-faint">Not imported</span>}
                            </td>
                          )}
                          <td className="py-2 pr-3 align-middle">
                            {creating ? (
                              <input
                                value={draft.name}
                                onChange={e => setDrafts({ ...drafts, [g.key]: { ...draft, name: e.target.value } })}
                                placeholder="Account name"
                                aria-label={`New account name for ${g.label}`}
                                className={`${reviewField} border-line`}
                              />
                            ) : <span className={existing ? 'text-muted-1' : 'text-faint'}>{existing?.name ?? '—'}</span>}
                          </td>
                          <td className="py-2 align-middle">
                            {creating ? (
                              <select
                                value={draft.type}
                                onChange={e => setDrafts({ ...drafts, [g.key]: { ...draft, type: e.target.value as AccountType | '' } })}
                                aria-label={`New account type for ${g.label}`}
                                className={`${reviewField} ${draft.type ? 'border-line' : 'border-warn-banner-border'}`}
                              >
                                <option value="">Choose a type</option>
                                {(Object.keys(ACCT_TYPE_LABEL) as AccountType[]).map(t => (
                                  <option key={t} value={t}>{ACCT_TYPE_LABEL[t]}</option>
                                ))}
                              </select>
                            ) : <span className={existing ? 'text-muted-1' : 'text-faint'}>{existing ? ACCT_TYPE_LABEL[existing.type] : '—'}</span>}
                          </td>
                        </tr>
                        {note && (
                          <tr>
                            <td />
                            <td colSpan={showTarget ? 4 : 3} className="pb-2">
                              <p role="alert" className={`m-0 text-xs ${note.tone}`}>{note.text}</p>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {groups.length === 1 && (
              <div className="overflow-x-auto">
                <div className="min-w-[520px]">
                  <div className="grid grid-cols-[5rem_1fr_6.4rem_5.6rem] font-mono text-[10px] tracking-[.06em] uppercase text-muted-3 py-1.5 border-b border-line-2">
                    <span>Ticker</span><span>Description</span>
                    <span className="text-right">Market value</span><span className="text-right">Price</span>
                  </div>
                  {groups[0].positions.map((p, i, all) => (
                    <div
                      key={i}
                      className={`grid grid-cols-[5rem_1fr_6.4rem_5.6rem] text-[12.5px] py-[5px] items-center ${
                        i < all.length - 1 ? 'border-b border-line-3' : ''
                      }`}
                    >
                      <span className="font-mono font-semibold text-brand-ink">{p.ticker}</span>
                      <span className="text-muted-1 text-[12px] truncate pr-2">{p.description ?? '—'}</span>
                      <span className="text-right font-mono text-[12px] text-brand-ink tabular-nums">{fmtUsd(p.marketValue)}</span>
                      <span className="text-right font-mono text-[12px] text-muted-1 tabular-nums">
                        {p.price ? fmtPrice(p.price) : '—'}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {importTargets.size > 0 && emptyMapped.size === 0 && (
              <ul className="text-xs text-muted-1 space-y-0.5">
                {[...importTargets].map(([id, { rows }]) => (
                  <li key={id}>
                    {accounts.some(a => a.id === id)
                      ? replaceSummary(countIn(id), rows.length, targetName(id))
                      : `Creates new account ${targetName(id)} with ${plural(rows.length, 'position')}.`}
                  </li>
                ))}
              </ul>
            )}
            {sharedTargets.length > 0 && emptyMapped.size === 0 && (
              <div role="alert" className="text-sm text-warn bg-warn-bg border border-warn-banner-border rounded-lg px-4 py-3 space-y-2">
                {sharedTargets.map(([id, { from }]) => (
                  <p key={id} className="m-0">
                    {listNames(from.map(g => g.label))} are {from.length === 2 ? 'both' : 'all'} mapped to{' '}
                    <strong>{targetName(id)}</strong>. Their holdings will be combined into
                    that one account, and holdings with the same ticker added together.
                  </p>
                ))}
                <p className="m-0">
                  Accounts in one file are usually separate accounts. To keep them separate, map each to its own account.
                </p>
                <label className="flex items-center gap-2 font-medium">
                  <input
                    type="checkbox"
                    checked={!combineUnconfirmed}
                    onChange={e => setCombineAgreed(e.target.checked ? combineSignature : '')}
                  />
                  Yes, combine them
                </label>
              </div>
            )}
            <div className="flex gap-2">
              <button onClick={confirmImport} disabled={importBlocked} className={btnPrimaryCompact}>
                Confirm import
              </button>
              <button onClick={resetImport} className={btnGhostCompact}>Cancel</button>
            </div>
          </div>
        </Card>
      )}

      {open && method === 'empower-totals' && accounts.length > 0 && (
        <Card title="Class totals">
          <div className="px-4 py-3 space-y-3">
            <p className="text-sm text-muted-1">Enter dollar totals per asset class from your provider's allocation view — e.g. Empower's Investments → Holdings → Allocation.</p>
            <div className="grid grid-cols-2 gap-3">
              {SUPPORTED_EMPOWER_CLASSES.map(ac => (
                <div key={ac}>
                  <label className="block text-xs text-muted-2 mb-1">{AC_LABEL[ac]}</label>
                  <input
                    type="number"
                    value={empowerTotals[ac] ?? ''}
                    onChange={e => setEmpowerTotals({ ...empowerTotals, [ac]: e.target.value })}
                    placeholder="$0"
                    className="w-full border border-line rounded px-2 py-1.5 text-sm text-right"
                  />
                </div>
              ))}
            </div>
            <button onClick={loadEmpowerTotals} className={btnPrimaryCompact}>Load totals</button>
          </div>
        </Card>
      )}

      {open && method === 'manual' && accounts.length > 0 && (
        <Card title="Manual entry">
          <div className="px-4 py-3">
            <div className="flex gap-2 items-end flex-wrap">
              <div>
                <label className="block text-xs text-muted-2 mb-1">Ticker</label>
                <input
                  value={manualRow.ticker}
                  onChange={e => setManualRow({ ...manualRow, ticker: e.target.value })}
                  placeholder="VTI"
                  className="w-24 border border-line rounded px-2 py-1.5 text-sm font-mono uppercase"
                  onKeyDown={e => e.key === 'Enter' && addManualRow()}
                />
              </div>
              <div>
                <label className="block text-xs text-muted-2 mb-1">Market value ($)</label>
                <input
                  type="number"
                  value={manualRow.marketValue}
                  onChange={e => setManualRow({ ...manualRow, marketValue: e.target.value })}
                  placeholder="10000"
                  className="w-32 border border-line rounded px-2 py-1.5 text-sm text-right"
                  onKeyDown={e => e.key === 'Enter' && addManualRow()}
                />
              </div>
              <div>
                <label className="block text-xs text-muted-2 mb-1">Price (optional)</label>
                <input
                  type="number"
                  value={manualRow.price}
                  onChange={e => setManualRow({ ...manualRow, price: e.target.value })}
                  placeholder="240.50"
                  className="w-28 border border-line rounded px-2 py-1.5 text-sm text-right"
                  onKeyDown={e => e.key === 'Enter' && addManualRow()}
                />
              </div>
              <button
                onClick={addManualRow}
                disabled={!manualRow.ticker.trim() || !manualRow.marketValue}
                className={btnPrimaryCompact}
              >
                Add
              </button>
            </div>
          </div>
        </Card>
      )}

      {open && (
        <HelpBox label="About importing positions">
          <p>
            Load the current market value of each holding. Positions replace any existing data for the
            account they go into — re-importing an account always starts fresh for that account.
          </p>
  
          <HelpSection title="How importing works">
            <HelpDef term="Auto-detect">Choose <strong>Import from file</strong> and pick your broker's CSV export — the app reads the file and selects the matching format automatically. If it can't tell, set the format yourself from the dropdown below the file picker. Supported: Schwab, Fidelity, Vanguard, E*TRADE, Merrill Edge, and Empower.</HelpDef>
            <HelpDef term="Multiple accounts in one file">Schwab, Fidelity, Vanguard, and Merrill exports may contain several accounts. The app detects each one and lets you put it into an account you've added, create a new account for it, or skip it. A new account's name and type are suggested from the file; check the type before confirming. (Vanguard's file has no account-name column, so its accounts appear by number.) E*TRADE and Empower export one account per file.</HelpDef>
            <HelpDef term="Where to export">Schwab: Accounts → Positions → Export. Fidelity: Accounts &amp; Trade → Portfolio → Download. Vanguard: My Accounts → Transaction History → Download (use the brokerage holdings CSV, which includes tickers). E*TRADE: Portfolios → Positions → Download (Collapsed View, All Positions). Merrill: Accounts → Holdings → expand lot detail → Export as .CSV.</HelpDef>
            <HelpDef term="Class totals">If you only have asset-class totals (not individual funds — e.g. from Empower's allocation view), choose <strong>Class totals</strong> and enter dollar amounts per class. Trade recommendations will be at the asset-class level only.</HelpDef>
            <HelpDef term="Manual entry">Choose <strong>Manual entry</strong> to type ticker + market value directly — for any position a CSV doesn't cover, or a one-off holding.</HelpDef>
          </HelpSection>
  
          <HelpSection title="Tips">
            <HelpDef term="Price (optional)">Supplying a share price is not required. If present, the Results tab shows share counts alongside dollar amounts.</HelpDef>
            <HelpDef term="Locked positions">Click the lock icon on any position row to freeze it. Locked positions count in totals and weights but are excluded from trades — useful for employer stock units or other positions you can't freely sell.</HelpDef>
            <HelpDef term="Unmapped tickers">If an imported ticker isn't in the built-in classification map, it will appear in the Classify tab with an amber badge. Resolve it there before running the final rebalance.</HelpDef>
          </HelpSection>
        </HelpBox>
      )}
    </>
  );
}

// ── One account's holdings ────────────────────────────────────────────────────
// The editable position rows for one account, with the inline "+ Position" row
// (issue #222) and Clear. Rendered inside the account's row on the Accounts
// screen (#355).

interface AccountHoldingsProps {
  account: Account;
  /** Every position in the portfolio; edits are written back whole. */
  positions: Position[];
  setPositions: Props['setPositions'];
}

export function AccountHoldings({ account, positions, setPositions }: AccountHoldingsProps) {
  function save(next: Position[], done: () => void) { saveVia(setPositions, next, done); }
  // Row keys follow a holding by ticker, and a row through a ticker edit, so neither a
  // refresh nor the edit itself swaps the row under the pointer.
  const renamedFrom = useRef(new Map<string, string>());
  const rowKeys = (rows: { pos: Position }[]) => {
    const used = new Set<string>();
    return rows.map(({ pos }) => {
      const natural = `${pos.accountId}:${pos.ticker}`;
      let key = renamedFrom.current.get(natural) ?? natural;
      while (used.has(key)) key += '+';
      used.add(key);
      return key;
    });
  };

  // ── Per-account inline "+ Add position" affordance (issue #222) ────────────
  // Which account groups currently have their inline add-row expanded, and
  // each one's in-progress draft (ticker / market value / price), keyed by
  // account id so several groups can be open independently.
  const [inlineAddOpen,   setInlineAddOpen]   = useState<Set<string>>(new Set());
  const [inlineAddDrafts, setInlineAddDrafts] = useState<Record<string, { ticker: string; marketValue: string; price: string }>>({});

  const blankInlineDraft = { ticker: '', marketValue: '', price: '' };

  function openInlineAdd(id: string) {
    setInlineAddOpen(prev => new Set(prev).add(id));
    setInlineAddDrafts(prev => (prev[id] ? prev : { ...prev, [id]: blankInlineDraft }));
  }
  function closeInlineAdd(id: string) {
    setInlineAddOpen(prev => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }
  function updateInlineAddDraft(id: string, patch: Partial<{ ticker: string; marketValue: string; price: string }>) {
    setInlineAddDrafts(prev => ({ ...prev, [id]: { ...(prev[id] ?? blankInlineDraft), ...patch } }));
  }
  // Enter commits and clears the draft but leaves the row open, for rapid
  // entry of several positions in a row.
  function commitInlineAdd(id: string) {
    const draft = inlineAddDrafts[id] ?? blankInlineDraft;
    const next = withAddedPosition(positions, id, draft);
    if (next) save(next, () => setInlineAddDrafts(prev => ({ ...prev, [id]: blankInlineDraft })));
  }

  // Update one position by its index in the master `positions` array.
  // `markEdited` is true for content edits (so the row gets a manual-edit indicator
  // and a fresh lastUpdatedAt stamp, issue #212), false for non-content toggles like
  // lock/unlock — those don't represent the user confirming the data is current.
  function updatePositionByIdx(idx: number, patch: Partial<Position>, markEdited: boolean) {
    setPositions(positions.map((p, i) =>
      i === idx ? { ...p, ...patch, ...(markEdited ? { edited: true, lastUpdatedAt: Date.now() } : {}) } : p
    ));
  }
  const rows = positions
    .map((pos, posIdx) => ({ pos, posIdx }))
    .filter(({ pos }) => pos.accountId === account.id);
  // Derived freshness (issue #212): max lastUpdatedAt across the account's positions.
  const freshest = accountFreshness(positions, account.id);
  const keys = rowKeys(rows);
  const adding = inlineAddOpen.has(account.id);

  return (
    <div>
      {rows.length === 0 && !adding && (
        <p className="m-0 py-2 pl-8 text-xs text-muted-2">
          No positions yet. Add them one at a time here, or bring them in with Add holdings.
        </p>
      )}
                  {/* relative: the sr-only header cells are absolute; without a positioned
                      scroll container they escape it and widen the page (§5.10, #452). */}
                  <div className="relative overflow-x-auto"><table className="w-full text-[12.5px]">
                    {rows.length > 0 && (
                      <thead>
                        <tr className="font-mono text-[10px] tracking-[.06em] uppercase text-muted-3">
                          <th scope="col" className="pl-1 md:pl-3 pr-0 py-1 md:w-6"><span className="sr-only">Status</span></th>
                          <th scope="col" className="px-2 py-1 font-normal text-left">Ticker</th>
                          {/* Phones: the description moves under the ticker (§5.10, #452). */}
                          <th scope="col" className="hidden sm:table-cell px-2 py-1 font-normal text-left">Description</th>
                          <th scope="col" className="px-2 py-1 font-normal text-right">Market value</th>
                          {/* Price is optional (market value is what counts), so phones leave it out. */}
                          <th scope="col" className="hidden sm:table-cell px-2 py-1 font-normal text-right">Price</th>
                          <th scope="col" className={`${account.type === 'TAXABLE' ? '' : 'hidden sm:table-cell '}px-2 py-1 font-normal text-right`}>
                            {account.type === 'TAXABLE' ? 'Cost basis' : <span className="sr-only">Cost basis (taxable accounts only)</span>}
                          </th>
                          <th scope="col" className="px-3 md:px-2 py-1 font-normal text-center">Lock</th>
                          <th scope="col" className="pl-5 md:pl-3 pr-4 md:pr-3 py-1"><span className="sr-only">Remove</span></th>
                        </tr>
                      </thead>
                    )}
                    <tbody className="divide-y divide-line-3">
                      {rows.map(({ pos: p, posIdx }, n) => (
                        <tr key={keys[n]} className={`hover:bg-paper ${p.locked ? 'opacity-60' : ''}`}>
                          {/* Status indicators: stale-lag dot (issue #212) + manual-edit pencil */}
                          <td className="pl-1 md:pl-3 pr-0 py-1.5 md:w-6">
                            <span className="inline-flex items-center gap-1">
                              {isLagging(positionFreshness(p), freshest) && (
                                <span
                                  className="inline-block w-1.5 h-1.5 rounded-full shrink-0"
                                  style={{ background: '#c98500' }}
                                  title="Not yet updated in this pass — may be stale"
                                  aria-label="May be stale"
                                />
                              )}
                              {p.edited && <span className="inline-flex text-warn" title="Manually edited" aria-label="Manually edited"><IconPencil size={13} /></span>}
                            </span>
                          </td>
                          {/* Ticker */}
                          <td className="px-2 py-1.5 font-mono font-medium sm:w-28">
                            <EditableCell
                              value={p.ticker}
                              uppercase
                              onCommit={v => {
                                const next = v.trim().toUpperCase();
                                if (!next) return;
                                if (next !== p.ticker) renamedFrom.current.set(`${p.accountId}:${next}`, keys[n]);
                                updatePositionByIdx(posIdx, { ticker: next }, true);
                              }}
                            />
                            {p.description && (
                              <div className="sm:hidden font-sans font-normal text-[11px] leading-tight text-gray-500 truncate max-w-[6rem]">{p.description}</div>
                            )}
                          </td>
                          {/* Description */}
                          <td className="hidden sm:table-cell px-2 py-1.5 text-gray-500 max-w-xs">
                            <EditableCell
                              value={p.description ?? ''}
                              onCommit={v => {
                                const next = v.trim();
                                updatePositionByIdx(posIdx, { description: next || undefined }, true);
                              }}
                            />
                          </td>
                          {/* Market value */}
                          <td className="px-2 py-1.5 text-right tabular-nums">
                            <EditableCell
                              value={String(p.marketValue)}
                              type="number"
                              align="right"
                              display={v => {
                                const n = parseFloat(v);
                                return isNaN(n) ? '—' : fmtUsd(n);
                              }}
                              onCommit={v => {
                                const n = parseFloat(v);
                                if (isNaN(n) || n < 0) return;
                                updatePositionByIdx(posIdx, { marketValue: n }, true);
                              }}
                            />
                          </td>
                          {/* Price (optional) */}
                          <td className="hidden sm:table-cell px-2 py-1.5 text-right tabular-nums text-gray-500 w-24">
                            <EditableCell
                              value={p.price != null ? String(p.price) : ''}
                              type="number"
                              align="right"
                              display={v => {
                                if (!v) return <span className="text-gray-300">—</span>;
                                const n = parseFloat(v);
                                return isNaN(n) ? '—' : fmtPrice(n);
                              }}
                              onCommit={v => {
                                const trimmed = v.trim();
                                if (!trimmed) {
                                  updatePositionByIdx(posIdx, { price: undefined }, true);
                                  return;
                                }
                                const n = parseFloat(trimmed);
                                if (isNaN(n) || n <= 0) return;
                                updatePositionByIdx(posIdx, { price: n }, true);
                              }}
                            />
                          </td>
                          {/* Cost basis (taxable accounts only — feeds tax-adjusted allocation, issue #7) */}
                          <td className={`${account.type === 'TAXABLE' ? '' : 'hidden sm:table-cell '}px-2 py-1.5 text-right tabular-nums text-gray-500 w-28`}>
                            {account.type === 'TAXABLE' ? (
                              <EditableCell
                                value={p.costBasis != null ? String(p.costBasis) : ''}
                                type="number"
                                align="right"
                                display={v => {
                                  if (!v) return <span className="text-gray-300" title="Cost basis (taxable only) — fills tax-adjusted allocation">—</span>;
                                  const n = parseFloat(v);
                                  return isNaN(n) ? '—' : fmtUsd(n);
                                }}
                                onCommit={v => {
                                  const trimmed = v.trim();
                                  if (!trimmed) {
                                    updatePositionByIdx(posIdx, { costBasis: undefined }, true);
                                    return;
                                  }
                                  const n = parseFloat(trimmed);
                                  if (isNaN(n) || n < 0) return;
                                  updatePositionByIdx(posIdx, { costBasis: n }, true);
                                }}
                              />
                            ) : (
                              <span className="text-gray-200">—</span>
                            )}
                          </td>
                          {/* Lock toggle */}
                          {/* Lock and Remove sit 44 px apart, centre to centre, so their touch
                              targets (.tap) don't overlap. */}
                          <td className="px-3 md:px-2 py-1.5 text-center w-8">
                            <button
                              onClick={() => updatePositionByIdx(posIdx, { locked: !p.locked }, false)}
                              title={p.locked ? 'Unlock position (allow trades)' : 'Lock position (exclude from trades)'}
                              aria-label={p.locked ? 'Unlock position (allow trades)' : 'Lock position (exclude from trades)'}
                              className={`tap inline-flex transition-colors ${p.locked ? 'text-warn hover:text-gray-400' : 'text-gray-300 hover:text-warn'}`}
                            >
                              {p.locked ? <IconLock size={15} /> : <IconLockOpen size={15} />}
                            </button>
                          </td>
                          {/* Remove */}
                          <td className="pl-5 md:pl-3 pr-4 md:pr-3 py-1.5 text-right w-8">
                            <button
                              onClick={() => setPositions(positions.filter((_, idx) => idx !== posIdx))}
                              className="tap inline-flex text-muted-2 hover:text-danger"
                              title="Remove"
                              aria-label={`Remove ${p.ticker}`}
                            ><IconX size={13} /></button>
                          </td>
                        </tr>
                      ))}
                      {/* Inline add-position entry row (issue #222). The trigger now
                          lives in the account header ("+ Add position"), so this row
                          renders ONLY while adding — a collapsed account costs no extra
                          vertical space. Indented to line up with the ticker column of
                          the position rows above (indicator w-6 + ticker px-2 ≈ pl-8). */}
                      {inlineAddOpen.has(account.id) && (
                        <tr>
                          <td colSpan={8} className="pl-8 pr-2 py-1">
                            <div
                              className="flex gap-2 items-end flex-wrap py-0.5"
                              onBlur={e => {
                                const next = e.relatedTarget as Node | null;
                                if (next && e.currentTarget.contains(next)) return;
                                const draft = inlineAddDrafts[account.id] ?? blankInlineDraft;
                                if (!draft.ticker.trim()) closeInlineAdd(account.id);
                              }}
                            >
                              <input
                                autoFocus
                                value={inlineAddDrafts[account.id]?.ticker ?? ''}
                                onChange={e => updateInlineAddDraft(account.id, { ticker: e.target.value })}
                                onKeyDown={e => {
                                  if (e.key === 'Enter') { e.preventDefault(); commitInlineAdd(account.id); }
                                  else if (e.key === 'Escape') { e.preventDefault(); closeInlineAdd(account.id); }
                                }}
                                placeholder="Ticker"
                                aria-label={`Ticker for new position in ${account.name}`}
                                className="w-20 border border-line rounded px-2 py-1 text-[12px] font-mono uppercase"
                              />
                              <input
                                type="number"
                                value={inlineAddDrafts[account.id]?.marketValue ?? ''}
                                onChange={e => updateInlineAddDraft(account.id, { marketValue: e.target.value })}
                                onKeyDown={e => {
                                  if (e.key === 'Enter') { e.preventDefault(); commitInlineAdd(account.id); }
                                  else if (e.key === 'Escape') { e.preventDefault(); closeInlineAdd(account.id); }
                                }}
                                placeholder="Market value ($)"
                                aria-label={`Market value for new position in ${account.name}`}
                                className="w-28 border border-line rounded px-2 py-1 text-[12px] text-right"
                              />
                              <input
                                type="number"
                                value={inlineAddDrafts[account.id]?.price ?? ''}
                                onChange={e => updateInlineAddDraft(account.id, { price: e.target.value })}
                                onKeyDown={e => {
                                  if (e.key === 'Enter') { e.preventDefault(); commitInlineAdd(account.id); }
                                  else if (e.key === 'Escape') { e.preventDefault(); closeInlineAdd(account.id); }
                                }}
                                placeholder="Price (optional)"
                                aria-label={`Price for new position in ${account.name} (optional)`}
                                className="w-24 border border-line rounded px-2 py-1 text-[12px] text-right"
                              />
                              <button
                                type="button"
                                onClick={() => commitInlineAdd(account.id)}
                                disabled={!(inlineAddDrafts[account.id]?.ticker ?? '').trim() || !(inlineAddDrafts[account.id]?.marketValue ?? '')}
                                className={btnGhostCompact}
                              >
                                Add
                              </button>
                              <button
                                type="button"
                                onClick={() => closeInlineAdd(account.id)}
                                aria-label="Cancel add position"
                                className="text-[11px] font-medium text-muted-2 hover:text-danger transition-colors"
                              >
                                Cancel
                              </button>
                            </div>
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table></div>
      <div className="flex items-center gap-8 md:gap-4 pl-8 py-3 md:py-1.5">
        <span
          role="button"
          tabIndex={0}
          aria-label={`Add position to ${account.name}`}
          onClick={() => openInlineAdd(account.id)}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openInlineAdd(account.id); } }}
          className="tap text-xs text-muted-2 hover:text-brand-600 hover:underline cursor-pointer whitespace-nowrap"
        >
          + Position
        </span>
        {rows.length > 0 && (
          <span
            role="button"
            tabIndex={0}
            aria-label={`Clear positions in ${account.name}`}
            onClick={() => setPositions(positions.filter(p => p.accountId !== account.id))}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setPositions(positions.filter(p => p.accountId !== account.id)); } }}
            className="tap text-xs text-muted-2 hover:text-danger hover:underline cursor-pointer"
          >
            Clear
          </span>
        )}
      </div>
    </div>
  );
}

// ── Per-account totals and the two pies ───────────────────────────────────────

export interface AccountSummary {
  /** Sum of the account's positions' market value. */
  total: number;
  /** Share of the household total, 0–100. */
  pct: number;
  count: number;
  /** Series colour, by the account's place in the list. */
  color: string;
  /** Latest import or edit (issue #212); undefined when nothing is tracked. */
  freshest: number | undefined;
}

/** Value, share, colour and freshness for every account, keyed by account id. */
export function summariseAccounts(accounts: Account[], positions: Position[]): Map<string, AccountSummary> {
  const totals = new Map<string, { total: number; count: number }>();
  for (const p of positions) {
    const t = totals.get(p.accountId) ?? { total: 0, count: 0 };
    t.total += p.marketValue;
    t.count += 1;
    totals.set(p.accountId, t);
  }
  const grand = accounts.reduce((s, a) => s + (totals.get(a.id)?.total ?? 0), 0);
  return new Map(accounts.map((a, idx) => {
    const t = totals.get(a.id) ?? { total: 0, count: 0 };
    return [a.id, {
      total: t.total,
      count: t.count,
      pct: grand > 0 ? (t.total / grand) * 100 : 0,
      color: ACCOUNT_COLORS[idx % ACCOUNT_COLORS.length],
      freshest: accountFreshness(positions, a.id),
    }];
  }));
}

/** "Updated …" label for an account's freshness. */
export const freshnessLabel = (freshest: number | undefined) => formatRelativeUpdate(Date.now(), freshest);

/** Household value by account and by account type. Nothing until there are positions. */
export function HoldingsCharts({ accounts, positions }: { accounts: Account[]; positions: Position[] }) {
  const summary = summariseAccounts(accounts, positions);
  const held = accounts.filter(a => (summary.get(a.id)?.count ?? 0) > 0);
  if (held.length === 0) return null;
  // Slices for the "by account type" pie — aggregate across accounts sharing the same type.
  const typeMap = new Map<string, number>();
  for (const a of held) typeMap.set(a.type, (typeMap.get(a.type) ?? 0) + summary.get(a.id)!.total);
  const typeSlices = [...typeMap.entries()]
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([type, value]) => ({
      label: ACCT_TYPE_LABEL[type] ?? type,
      value,
      color: ACCT_TYPE_COLOR[type] ?? '#9ca3af',
    }));
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
      <div className="border border-line rounded-xl bg-white p-4 shadow-[0_1px_2px_rgba(8,40,85,.04)]">
        <PieChart
          title="By account"
          slices={held.map(a => ({ label: a.name, value: summary.get(a.id)!.total, color: summary.get(a.id)!.color }))}
        />
      </div>
      <div className="border border-line rounded-xl bg-white p-4 shadow-[0_1px_2px_rgba(8,40,85,.04)]">
        <PieChart title="By account type" slices={typeSlices} />
      </div>
    </div>
  );
}
