import { useRef, useState, useEffect, type ReactNode } from 'react';
import type { Account, AssetClass, Position } from '../engine/types';
import { parseSchwabMultiCsv } from '../ingest/adapters/schwab';
import { parseFidelityMultiCsv } from '../ingest/adapters/fidelity';
import { parseVanguardMultiCsv } from '../ingest/adapters/vanguard';
import { parseMerrillMultiCsv } from '../ingest/adapters/merrill';
import { parseEtradeCsv } from '../ingest/adapters/etrade';
import { detectFormat } from '../ingest/detect';
import type { CsvParseResult, DiscoveredAccount, MultiAccountResult } from '../ingest/csv';
import { parseEmpowerCsv, parseEmpowerTotals, SUPPORTED_EMPOWER_CLASSES } from '../ingest/adapters/empower';
import { AC_LABEL, ACCT_TYPE_COLOR, ACCT_TYPE_LABEL, ACCT_TYPE_TAG_LABEL, ACCOUNT_SERIES_COLORS, fmtPctValue, fmtPrice, fmtUsd } from './fmt';
import { PieChart } from './PieChart';
import { HelpBox, HelpDef, HelpSection } from './HelpBox';
import { IconLock, IconLockOpen, IconX, IconPencil, IconChevronDown, IconChevronRight, IconUpload } from './icons';
import { accountFreshness, formatRelativeUpdate, isLagging } from '../ingest/freshness';
import { combineSameTicker } from '../ingest/compose';
import { Card, AcctTypeTag, StatusChip } from './card';
import { btnPrimaryCompact, btnGhostCompact } from './buttons';
import { segmentedTrackStyle, segmentStyle } from './segmented';

// A broker CSV format. These are auto-detected from the file's contents
// (detectFormat) and can also be picked manually from the Format dropdown.
type FileFormat = 'schwab' | 'fidelity' | 'vanguard' | 'etrade' | 'merrill' | 'empower';

// How the user supplies positions: a broker file (the common path), per-class
// dollar totals ("Class totals", the Empower-derived synthetic-ticker path),
// or typing rows by hand. Chosen via the Source segmented control.
type InputMethod = 'file' | 'empower-totals' | 'manual';

interface Props {
  accounts: Account[];
  positions: Position[];
  /** False: not applied yet (a question is open); `onApplied` runs if it is. */
  setPositions: (p: Position[], onApplied?: () => void) => boolean | void;
  /** Signed-in mode: the Linked accounts card, and what linked accounts show. */
  linkedCard?: ReactNode;
  linkedSource?: ReadonlyMap<string, 'synced' | 'manual'>;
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

// ── Component ─────────────────────────────────────────────────────────────────

export function PositionsPanel({ accounts, positions, setPositions, linkedCard, linkedSource }: Props) {
  const firstAccountId = accounts[0]?.id ?? '';
  const [accountId,     setAccountId]     = useState(firstAccountId);
  const [method,        setMethod]        = useState<InputMethod>('file');
  const [fileFormat,    setFileFormat]    = useState<FileFormat>(() => defaultFormat(accounts[0]?.institution ?? ''));
  // Whether the current fileFormat was set by content detection (vs. a guess or
  // a manual pick) — drives the "Auto-detected" badge.
  const [detected,      setDetected]      = useState(false);
  // Raw text + name of the loaded file, kept so changing the Format dropdown can
  // re-parse the same file without re-uploading.
  const [fileText,      setFileText]      = useState<string | null>(null);
  const [fileName,      setFileName]      = useState<string | null>(null);
  const [preview,       setPreview]       = useState<Position[] | null>(null);
  // The account in the file a preview came from, when a multi-account format
  // found exactly one — shown so the user can check it is the right account.
  const [previewSource, setPreviewSource] = useState<DiscoveredAccount | null>(null);
  const [parseErrors,   setParseErrors]   = useState<string[]>([]);
  const [manualRow,     setManualRow]     = useState({ ticker: '', marketValue: '', price: '' });
  const [empowerTotals, setEmpowerTotals] = useState<Partial<Record<AssetClass, string>>>({});
  // Multi-account flow (Fidelity / Schwab / Vanguard / Merrill exports).
  const [multiAccount,  setMultiAccount]  = useState<MultiAccountResult | null>(null);
  const [accountMapping, setAccountMapping] = useState<Record<string, string>>({});
  // The combination the user has agreed to, as a signature of the mapping (#234).
  const [combineAgreed, setCombineAgreed] = useState('');
  // Set of account IDs whose position rows are collapsed.
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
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
  const fileRef = useRef<HTMLInputElement>(null);

  function toggleCollapsed(id: string) {
    setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  // Clear any in-progress import (preview, mapping, loaded file, errors).
  function resetImport() {
    setPreview(null);
    setParseErrors([]);
    setMultiAccount(null);
    setAccountMapping({}); setCombineAgreed('');
    setFileText(null);
    setFileName(null);
    setDetected(false);
  }

  // When the user switches account, re-seed the format guess and clear any
  // in-progress import.
  useEffect(() => {
    const acct = accounts.find(a => a.id === accountId);
    if (acct) setFileFormat(defaultFormat(acct.institution));
    resetImport();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- must re-seed and clear the import only when the selected account changes, not when the accounts list is edited
  }, [accountId]);

  // Keep accountId in sync if accounts list changes (e.g. first account added).
  useEffect(() => {
    if (!accountId && accounts.length > 0) {
      setAccountId(accounts[0].id);
      setFileFormat(defaultFormat(accounts[0].institution));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only picks a default when the accounts list changes; reacting to accountId would re-select after the user clears it
  }, [accounts]);

  // Parse already-read CSV text with a specific format and route the result:
  // multi-account formats discover-and-map (or preview directly when a single
  // account is found); single-account formats preview against the selected
  // account.
  function parseText(fmt: FileFormat, text: string) {
    const multiParser = MULTI_PARSERS[fmt];
    if (multiParser) {
      const multiResult = multiParser(text);
      setParseErrors(multiResult.errors);

      if (multiResult.discovered.length <= 1) {
        // Single account — assign all positions to the currently-selected account.
        const num = multiResult.discovered[0]?.accountNumber;
        const raw = num ? (multiResult.positionsByNumber[num] ?? []) : [];
        setPreview(raw.map(p => ({ ...p, accountId })));
        setPreviewSource(multiResult.discovered[0] ?? null);
        setMultiAccount(null);
      } else {
        // Multiple accounts — show the mapping step.
        // Auto-match by name similarity so common cases need no manual selection.
        // An account with nothing to import is never pre-selected: mapping it
        // would empty the target account (#304).
        const initMapping: Record<string, string> = {};
        for (const disc of multiResult.discovered) {
          if ((multiResult.positionsByNumber[disc.accountNumber]?.length ?? 0) === 0) {
            initMapping[disc.accountNumber] = '';
            continue;
          }
          const nameLower = disc.accountName.toLowerCase();
          const matches = accounts.filter(a =>
            a.name.toLowerCase().includes(nameLower) ||
            nameLower.includes(a.name.toLowerCase())
          );
          // Only an unambiguous name match is pre-selected (#234).
          initMapping[disc.accountNumber] = matches.length === 1 ? matches[0].id : '';
        }
        // Two file accounts may feed one app account (they are combined, #234),
        // but only by the user's choice: leave every contested auto-match blank.
        const picked = Object.values(initMapping).filter(Boolean);
        for (const [num, id] of Object.entries(initMapping)) {
          if (id && picked.indexOf(id) !== picked.lastIndexOf(id)) initMapping[num] = '';
        }
        setPreview(null);
        setMultiAccount(multiResult);
        setAccountMapping(initMapping);
      }
    } else {
      // Single-account CSV formats (E*TRADE, Empower).
      const singleParser = SINGLE_PARSERS[fmt] ?? parseEmpowerCsv;
      const result = singleParser(text, accountId);
      setParseErrors(result.errors);
      setMultiAccount(null);
      setPreview(result.positions);
      setPreviewSource(null);
    }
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
      setPreview(null);
      setParseErrors([]);
      setMultiAccount(null);
      setAccountMapping({}); setCombineAgreed('');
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

  function confirmImport() {
    // An empty preview would only delete the account's rows (#304).
    if (!preview || preview.length === 0) return;
    // One Date.now() for the whole import (issue #212) — every row in this
    // confirm gets the same stamp, so a fresh import never self-flags as
    // "lagging" (see isLagging) and doubles as an import-success confirmation
    // via the account's "Updated just now" freshness reading.
    const stampedAt = Date.now();
    const stamped = preview.map(p => ({ ...p, lastUpdatedAt: stampedAt }));
    save(mergePositions(positions, stamped, accountId), () => {
      setPreview(null);
      setParseErrors([]);
    });
  }

  const listNames = (names: string[]) =>
    names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

  // ── Multi-account confirm guards ──────────────────────────────────────────
  const countIn = (id: string) => positions.filter(p => p.accountId === id).length;
  const fileCount = (num: string) => multiAccount?.positionsByNumber[num]?.length ?? 0;
  const mappedDiscovered = (multiAccount?.discovered ?? []).filter(d => accountMapping[d.accountNumber]);
  // A file account with no positions, mapped to an app account, would only
  // empty that account (#304).
  const emptyMapped = new Set(mappedDiscovered.filter(d => fileCount(d.accountNumber) === 0).map(d => d.accountNumber));

  // What the import writes to each target account. Several file accounts mapped
  // to one account are combined, same-ticker rows summed — the rule linked
  // accounts already follow (#234) — instead of the last one replacing the rest.
  const importTargets = new Map<string, { from: DiscoveredAccount[]; rows: Position[] }>();
  for (const d of mappedDiscovered) {
    const id = accountMapping[d.accountNumber];
    const t = importTargets.get(id) ?? { from: [], rows: [] };
    t.from.push(d);
    t.rows.push(...(multiAccount?.positionsByNumber[d.accountNumber] ?? []).map(p => ({ ...p, accountId: id })));
    importTargets.set(id, t);
  }
  for (const t of importTargets.values()) t.rows = combineSameTicker(t.rows);

  // Combining is allowed but must be meant (#234): two accounts in one file are
  // usually separate accounts (a taxable account and an IRA), and merging them
  // puts both under one account type. The agreement is tied to the exact
  // mapping, so changing any shared choice asks again.
  const sharedTargets = [...importTargets].filter(([, t]) => t.from.length > 1);
  const combineSignature = sharedTargets
    .map(([id, t]) => `${id}:${t.from.map(d => d.accountNumber).join(',')}`)
    .join('|');
  const combineUnconfirmed = sharedTargets.length > 0 && combineAgreed !== combineSignature;
  const multiBlocked = mappedDiscovered.length === 0 || emptyMapped.size > 0 || combineUnconfirmed;

  function confirmMultiImport() {
    if (!multiAccount || multiBlocked) return;
    const stampedAt = Date.now();
    let updated = positions;
    for (const [appId, { rows }] of importTargets) {
      updated = mergePositions(updated, rows.map(p => ({ ...p, lastUpdatedAt: stampedAt })), appId);
    }
    save(updated, () => {
      setMultiAccount(null);
      setAccountMapping({}); setCombineAgreed('');
      setParseErrors([]);
    });
  }

  // Shared add-a-position path (issue #222): both the top-of-page manual-add
  // control and the per-account inline "+ Add position" affordance funnel
  // through here, so a position added either way gets the same validation and
  // the same fresh lastUpdatedAt stamp (issue #212) — a newly added position
  // must never read as stale. Runs `done` once the position is added, so callers
  // can clear their draft.
  function addPositionTo(targetAccountId: string, row: { ticker: string; marketValue: string; price: string }, done: () => void): void {
    const mv = parseFloat(row.marketValue);
    if (!row.ticker.trim() || !targetAccountId || isNaN(mv) || mv <= 0) return;
    const pos: Position = {
      accountId:   targetAccountId,
      ticker:      row.ticker.trim().toUpperCase(),
      marketValue: mv,
      price:       row.price ? parseFloat(row.price) || undefined : undefined,
      lastUpdatedAt: Date.now(),
    };
    save(mergePositions(positions, [
      ...positions.filter(p => p.accountId === targetAccountId && p.ticker !== pos.ticker),
      pos,
    ], targetAccountId), done);
  }

  function addManualRow() {
    addPositionTo(accountId, manualRow, () => setManualRow({ ticker: '', marketValue: '', price: '' }));
  }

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
    addPositionTo(id, draft, () => setInlineAddDrafts(prev => ({ ...prev, [id]: blankInlineDraft })));
  }
  // Header "+ Add position" trigger: the entry row lives inside the account's
  // (collapsible) table, so make sure the group is expanded before opening it.
  function beginInlineAdd(id: string) {
    setCollapsed(prev => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    openInlineAdd(id);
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

  // Update one position by its index in the master `positions` array.
  // `markEdited` is true for content edits (so the row gets a manual-edit indicator
  // and a fresh lastUpdatedAt stamp, issue #212), false for non-content toggles like
  // lock/unlock — those don't represent the user confirming the data is current.
  function updatePositionByIdx(idx: number, patch: Partial<Position>, markEdited: boolean) {
    setPositions(positions.map((p, i) =>
      i === idx ? { ...p, ...patch, ...(markEdited ? { edited: true, lastUpdatedAt: Date.now() } : {}) } : p
    ));
  }

  // Enrich groups with per-account totals and colour assignments. Carry the
  // original `positions` index so inline edits can identify the source row even
  // after its ticker has been renamed.
  const allGrouped = accounts
    .map((account, idx) => {
      const rows = positions
        .map((pos, posIdx) => ({ pos, posIdx }))
        .filter(({ pos }) => pos.accountId === account.id);
      const total = rows.reduce((s, { pos }) => s + pos.marketValue, 0);
      return { account, rows, total, color: ACCOUNT_COLORS[idx % ACCOUNT_COLORS.length] };
    })
    .filter(g => g.rows.length > 0);

  const grandTotal = allGrouped.reduce((s, g) => s + g.total, 0);

  // Slices for the "by account type" pie — aggregate across accounts sharing the same type.
  const typeMap = new Map<string, number>();
  for (const g of allGrouped) {
    const t = g.account.type;
    typeMap.set(t, (typeMap.get(t) ?? 0) + g.total);
  }
  const typeSlices = [...typeMap.entries()]
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([type, value]) => ({
      label: ACCT_TYPE_LABEL[type] ?? type,
      value,
      color: ACCT_TYPE_COLOR[type] ?? '#9ca3af',
    }));

  const formatHint = FORMAT_META.find(m => m.id === fileFormat)?.hint ?? '';

  if (accounts.length === 0) {
    return (
      <div className="flex flex-col gap-4">
        {linkedCard}
        <p className="text-sm text-warn bg-warn-bg border border-warn-banner-border rounded-lg px-4 py-3">
          Add at least one account in the Accounts tab before importing positions.
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">

      <HelpBox label="About importing positions">
        <p>
          Load the current market value of each holding. Positions replace any existing data for the
          selected account — re-importing an account always starts fresh for that account.
        </p>

        <HelpSection title="How importing works">
          <HelpDef term="Auto-detect">Choose <strong>Import from file</strong> and pick your broker's CSV export — the app reads the file and selects the matching format automatically. If it can't tell, set the format yourself from the dropdown below the file picker. Supported: Schwab, Fidelity, Vanguard, E*TRADE, Merrill Edge, and Empower.</HelpDef>
          <HelpDef term="Multiple accounts in one file">Schwab, Fidelity, Vanguard, and Merrill exports may contain several accounts. The app detects each one and lets you map it to a registered account. (Vanguard's file has no account-name column, so its accounts appear by number.) E*TRADE and Empower export one account per file.</HelpDef>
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

      {linkedCard}

      {/* ── SOURCE card ─────────────────────────────────────────────────────── */}
      <Card title="Source">
        <div className="px-4 py-3.5 flex flex-col gap-3">
          {/* max-w-full + overflow-x-auto so on narrow viewports the track scrolls
              horizontally instead of shrinking segments and wrapping their labels. */}
          <div className="self-start max-w-full overflow-x-auto">
            <div style={segmentedTrackStyle} role="tablist" aria-label="Import source" className="w-max">
              {METHOD_META.map(m => (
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

          <div className="flex gap-5 items-end flex-wrap">
            {/* Into account */}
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
          {method === 'file' && !preview && !multiAccount && (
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

      {parseErrors.length > 0 && (
        <div className="bg-danger-bg border border-danger-hover-border rounded-lg p-3 text-sm text-danger space-y-1">
          {parseErrors.map((e, i) => <div key={i}>{e}</div>)}
        </div>
      )}

      {/* Multi-account mapping step (Fidelity / Schwab all-accounts) */}
      {multiAccount && (
        <Card title={`Map accounts · ${multiAccount.discovered.length} found`}>
          <div className="px-4 py-3 space-y-4">
            <p className="text-xs text-muted-1">
              {multiAccount.discovered.length} accounts found in the file. Route each one to an account you've added, or skip it.
            </p>
            <div className="space-y-2">
              {multiAccount.discovered.map(disc => {
                const posCount = multiAccount.positionsByNumber[disc.accountNumber]?.length ?? 0;
                return (
                  <div key={disc.accountNumber} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium text-brand-ink truncate">{disc.accountName}</div>
                      <div className="font-mono text-[10.5px] text-muted-3">
                        {disc.accountNumber} · {posCount} position{posCount !== 1 ? 's' : ''}
                      </div>
                    </div>
                    <span className="text-muted-3 text-sm shrink-0" aria-hidden="true">→</span>
                    <select
                      value={accountMapping[disc.accountNumber] ?? ''}
                      onChange={e => setAccountMapping({ ...accountMapping, [disc.accountNumber]: e.target.value })}
                      aria-label={`Map ${disc.accountName} to an account`}
                      className="border border-line rounded-lg px-2.5 py-1.5 text-sm bg-white min-w-44"
                    >
                      <option value="">— skip —</option>
                      {accounts.map(a => (
                        <option key={a.id} value={a.id}>{a.name}</option>
                      ))}
                    </select>
                    {emptyMapped.has(disc.accountNumber) && (
                      <p role="alert" className="basis-full text-xs text-danger">
                        Nothing to import from this account. Importing it would empty{' '}
                        {accounts.find(a => a.id === accountMapping[disc.accountNumber])?.name}; choose skip.
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
            {importTargets.size > 0 && emptyMapped.size === 0 && (
              <ul className="text-xs text-muted-1 space-y-0.5">
                {[...importTargets].map(([id, { rows }]) => (
                  <li key={id}>
                    {replaceSummary(countIn(id), rows.length, accounts.find(a => a.id === id)?.name ?? id)}
                  </li>
                ))}
              </ul>
            )}
            {sharedTargets.length > 0 && emptyMapped.size === 0 && (
              <div role="alert" className="text-sm text-warn bg-warn-bg border border-warn-banner-border rounded-lg px-4 py-3 space-y-2">
                {sharedTargets.map(([id, { from }]) => (
                  <p key={id} className="m-0">
                    {listNames(from.map(d => d.accountName))} are {from.length === 2 ? 'both' : 'all'} mapped to{' '}
                    <strong>{accounts.find(a => a.id === id)?.name ?? id}</strong>. Their holdings will be combined into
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
              <button
                onClick={confirmMultiImport}
                disabled={multiBlocked}
                className={btnPrimaryCompact}
              >
                Confirm import
              </button>
              <button
                onClick={() => { setMultiAccount(null); setAccountMapping({}); setCombineAgreed(''); setParseErrors([]); }}
                className={btnGhostCompact}
              >
                Cancel
              </button>
            </div>
          </div>
        </Card>
      )}

      {preview && (
        <Card title={`Preview · ${preview.length} position${preview.length !== 1 ? 's' : ''} parsed`}>
          <div className="px-4 pt-1 pb-3 overflow-x-auto">
            <div className="min-w-[520px]">
              <div className="grid grid-cols-[5rem_1fr_6.4rem_5.6rem] font-mono text-[10px] tracking-[.06em] uppercase text-muted-3 py-1.5 border-b border-line-2">
                <span>Ticker</span><span>Description</span>
                <span className="text-right">Market value</span><span className="text-right">Price</span>
              </div>
              {preview.map((p, i) => (
                <div
                  key={i}
                  className={`grid grid-cols-[5rem_1fr_6.4rem_5.6rem] text-[12.5px] py-[5px] items-center ${
                    i < preview.length - 1 ? 'border-b border-line-3' : ''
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
          <div className="px-4 pb-3 space-y-2">
            {previewSource && (
              <p className="text-xs text-muted-1">
                From {previewSource.accountName}
                {previewSource.accountName !== previewSource.accountNumber && ` (${previewSource.accountNumber})`} in the file.
              </p>
            )}
            {preview.length === 0 ? (
              <p role="alert" className="text-xs text-danger">
                No positions found in this file, so there is nothing to import. Check the format, or export the file again.
              </p>
            ) : (
              <p className="text-xs text-muted-1">
                {replaceSummary(countIn(accountId), preview.length, accounts.find(a => a.id === accountId)?.name ?? 'this account')}
              </p>
            )}
          </div>
          <div className="px-4 pb-3 flex gap-2">
            <button onClick={confirmImport} disabled={preview.length === 0} className={btnPrimaryCompact}>Confirm import</button>
            <button onClick={() => { setPreview(null); setParseErrors([]); }} className={btnGhostCompact}>Cancel</button>
          </div>
        </Card>
      )}

      {method === 'empower-totals' && (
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

      {method === 'manual' && (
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

      {/* Loaded positions — pie charts + collapsible account groups (POSITIONS · n) */}
      {allGrouped.length > 0 && (
        <>
          {/* Pie charts: by account and by account type */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="border border-line rounded-xl bg-white p-4 shadow-[0_1px_2px_rgba(8,40,85,.04)]">
              <PieChart
                title="By account"
                slices={allGrouped.map(g => ({ label: g.account.name, value: g.total, color: g.color }))}
              />
            </div>
            <div className="border border-line rounded-xl bg-white p-4 shadow-[0_1px_2px_rgba(8,40,85,.04)]">
              <PieChart
                title="By account type"
                slices={typeSlices}
              />
            </div>
          </div>

          {/* Positions grouped by account inside one card */}
          <Card title={`Positions · ${positions.length}`} meta="Click any cell to edit">
            <div className="px-4 pt-1 pb-2.5">
          {allGrouped.map(({ account, rows, total, color }) => {
            const pct = grandTotal > 0 ? (total / grandTotal) * 100 : 0;
            const isOpen = !collapsed.has(account.id);
            // Derived freshness (issue #212): max lastUpdatedAt across the account's
            // positions, and the relative "Updated …" label. undefined = nothing tracked
            // yet (legacy) — the label is then suppressed rather than shown as stale.
            const freshest = accountFreshness(positions, account.id);
            const keys = rowKeys(rows);
            const updatedLabel = formatRelativeUpdate(Date.now(), freshest);
            return (
              <div key={account.id}>
                {/* Group header row — clickable to collapse */}
                <button
                  className="w-full flex items-center gap-2.5 py-2 border-b border-line-2 text-left"
                  onClick={() => toggleCollapsed(account.id)}
                  aria-expanded={isOpen}
                >
                  {/* Chevron */}
                  <span className="text-muted-2 inline-flex">{isOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}</span>

                  {/* Colour swatch */}
                  <span className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: color }} />

                  {/* Name + type tag */}
                  <span className="text-[13px] font-semibold text-brand-ink">{account.name}</span>
                  <AcctTypeTag
                    label={ACCT_TYPE_TAG_LABEL[account.type]}
                    color={ACCT_TYPE_COLOR[account.type] ?? '#8792a0'}
                    taxable={account.type === 'TAXABLE'}
                  />
                  {linkedSource?.get(account.id) === 'synced' && <StatusChip tone="ok">Synced</StatusChip>}
                  {linkedSource?.get(account.id) === 'manual' && (
                    <span title="The next sync with newer data replaces these rows"><StatusChip tone="info">Yours until next sync</StatusChip></span>
                  )}
                  {freshest !== undefined && (
                    <span
                      className="font-mono text-[10.5px] text-faint"
                      title="When this account's holdings were last imported or edited"
                    >
                      {updatedLabel}
                    </span>
                  )}

                  {/* Right cluster (issue #222). The redundant "N positions" count is
                      dropped; the total and % of household right-align toward the
                      market-value and price columns, and "+ Position" / "Clear" get
                      their own room on the right. Wrapped in one flex span (no gap) so
                      the slot widths — sized to the price / cost-basis / control columns
                      — line the header up with the table columns below, independent of
                      the header's own gap. stopPropagation on the actions so a click
                      doesn't toggle the group's collapse. */}
                  <span className="ml-auto flex items-center">
                    <span className="font-mono text-[12px] font-medium text-brand-ink tabular-nums pr-2">{fmtUsd(total)}</span>
                    <span className="font-mono text-[10.5px] text-faint tabular-nums w-24 pr-2 text-right">
                      {fmtPctValue(pct)}
                    </span>
                    <span
                      role="button"
                      tabIndex={0}
                      aria-label={`Add position to ${account.name}`}
                      onClick={e => { e.stopPropagation(); beginInlineAdd(account.id); }}
                      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); beginInlineAdd(account.id); } }}
                      className="text-xs text-muted-2 hover:text-brand-600 hover:underline w-28 text-right cursor-pointer whitespace-nowrap"
                    >
                      + Position
                    </span>
                    <span
                      role="button"
                      tabIndex={0}
                      onClick={e => { e.stopPropagation(); setPositions(positions.filter(p => p.accountId !== account.id)); }}
                      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); setPositions(positions.filter(p => p.accountId !== account.id)); } }}
                      className="text-xs text-muted-2 hover:text-danger hover:underline w-[69px] text-right cursor-pointer"
                    >
                      Clear
                    </span>
                  </span>
                </button>

                {/* Position rows — hidden when collapsed */}
                {isOpen && (
                  <div className="overflow-x-auto"><table className="w-full text-[12.5px]">
                    <tbody className="divide-y divide-line-3">
                      {rows.map(({ pos: p, posIdx }, n) => (
                        <tr key={keys[n]} className={`hover:bg-paper ${p.locked ? 'opacity-60' : ''}`}>
                          {/* Status indicators: stale-lag dot (issue #212) + manual-edit pencil */}
                          <td className="pl-3 pr-0 py-1.5 w-6">
                            <span className="inline-flex items-center gap-1">
                              {isLagging(p.lastUpdatedAt, freshest) && (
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
                          <td className="px-2 py-1.5 font-mono font-medium w-28">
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
                          </td>
                          {/* Description */}
                          <td className="px-2 py-1.5 text-gray-500 max-w-xs">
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
                          <td className="px-2 py-1.5 text-right tabular-nums text-gray-500 w-24">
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
                          <td className="px-2 py-1.5 text-right tabular-nums text-gray-500 w-28">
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
                          <td className="px-2 py-1.5 text-center w-8">
                            <button
                              onClick={() => updatePositionByIdx(posIdx, { locked: !p.locked }, false)}
                              title={p.locked ? 'Unlock position (allow trades)' : 'Lock position (exclude from trades)'}
                              aria-label={p.locked ? 'Unlock position (allow trades)' : 'Lock position (exclude from trades)'}
                              className={`inline-flex transition-colors ${p.locked ? 'text-warn hover:text-gray-400' : 'text-gray-300 hover:text-warn'}`}
                            >
                              {p.locked ? <IconLock size={15} /> : <IconLockOpen size={15} />}
                            </button>
                          </td>
                          {/* Remove */}
                          <td className="px-3 py-1.5 text-right w-8">
                            <button
                              onClick={() => setPositions(positions.filter((_, idx) => idx !== posIdx))}
                              className="inline-flex text-muted-2 hover:text-danger"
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
                )}
              </div>
            );
          })}
            </div>
          </Card>
        </>
      )}
    </div>
  );
}
