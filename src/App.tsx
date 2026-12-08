// src/App.tsx — Drift branded shell
// Brand changes vs original:
//   • DriftWordmark (height=32) replaces tile Logo
//   • Active tab: brand-600 (Anchor Blue) replaces indigo-600
//   • Demo banner: brand-50/200/800 replaces indigo-50/200/800
//   • Results tab badge: brand-100/700 replaces indigo-100/700
//   • "How it works" hover: brand-200/brand-50 replaces indigo-200/indigo-50
import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import type { Account, AssetClass, FundDecomposition, Position, Strategy } from './engine/types';
import { DEFAULT_STRATEGY } from './engine/strategy';
import { rebalance } from './engine/rebalance';
import { resolveTradeVehicles } from './engine/resolve';
import { makeClassifier } from './engine/classify';
import { OverviewPanel } from './ui/OverviewPanel';
import { AccountsPanel } from './ui/AccountsPanel';
import { PositionsPanel } from './ui/PositionsPanel';
import { ClassifyPanel } from './ui/ClassifyPanel';
import { StrategyPanel } from './ui/StrategyPanel';
import { ResultsPanel } from './ui/ResultsPanel';
import { fmtUsd, rollupFamilies, ALLOCATION_FAMILIES } from './ui/fmt';
import { effectiveTolerance } from './engine/utils';
import { ALL_ASSET_CLASSES } from './engine/types';
import { DriftWordmark } from './ui/Logo';
import { HowItWorksDrawer } from './ui/HowItWorksDrawer';
import { ConfirmDialog } from './ui/ConfirmDialog';
import { LandingPage } from './ui/LandingPage';
import { FooterPrivacyNote } from './ui/privacyCopy';
import { WorkflowRail, type RailStep } from './ui/WorkflowRail';
import { IconX, IconInfo, IconDownload, IconUpload } from './ui/icons';
import {
  buildState, clearState, DEFAULT_APP_STATE, saveJson, loadJson,
  loadState, saveState, saveIntervalBackup, savePinnedBackup, type AppState,
  acknowledgeRevision, isStateStale, isForeignSaveEvent, stateMatchesStored,
  hasUnreadableState, downloadUnreadableState, discardUnreadableState,
} from './store';
import { appStateSchema, type LinkedPositionOverride, type Person, type Reminder } from './ingest/schema';
import SAMPLE_PORTFOLIO from './data/sample-portfolio.json';
import {
  composePositions, editedAccounts, editPositions, moveLocks, replacedRows, sameRows, syncedAccounts, type PositionEdit,
} from './ingest/compose';
import { usePortfolioSync } from './sync/usePortfolioSync';
import { useLinkedData } from './sync/useLinkedData';
import { useLinking } from './sync/useLinking';
import { resultNotices } from './sync/linkedRules';
import { LinkedAccountsCard } from './ui/linked/LinkedAccountsCard';
import { LinkedWarnings } from './ui/linked/LinkedWarnings';
import { LinkedNotice } from './ui/sync/LinkedNotice';
import { SyncStatusBadge } from './ui/sync/SyncStatusBadge';
import { SyncDialogs } from './ui/sync/SyncDialogs';
import { AccountMenu } from './ui/account/AccountMenu';
import { getSessionState, useSession } from './sync/session';

type Tab = 'overview' | 'accounts' | 'positions' | 'classify' | 'strategy' | 'results';

const TABS: { id: Tab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'accounts', label: 'Accounts' },
  { id: 'positions', label: 'Positions' },
  { id: 'classify', label: 'Classify' },
  { id: 'strategy', label: 'Strategy' },
  { id: 'results',  label: 'Results' },
];

// Plain localStorage flag (not part of the AppState schema/rebalancer-v1
// slot) recording that the user dismissed the beta banner (#152).
const BETA_BANNER_DISMISSED_KEY = 'rebalancer-beta-banner-dismissed';

// Demo mode: ?demo in the URL → load sample portfolio instead of localStorage.
const _demoRequested = new URLSearchParams(window.location.search).has('demo');
const _demoParsed    = _demoRequested ? appStateSchema.safeParse(SAMPLE_PORTFOLIO) : null;
const _isDemoInit    = _demoParsed?.success === true;
if (_isDemoInit) window.history.replaceState({}, '', window.location.pathname);

// Back from SnapTrade's connection portal (api/v1/snaptrade/connect.ts RETURN_PATH).
const _linkedReturn = new URLSearchParams(window.location.search).has('linked');
if (_linkedReturn) window.history.replaceState({}, '', window.location.pathname);

const loadResult = _isDemoInit ? null : loadState();
// The version this tab starts from: a save by another tab after this point is a conflict (#332).
acknowledgeRevision();
// The bundled sample portfolio is schema-valid, so the AppState cast holds
// (see the AppState type note in ingest/schema.ts).
const saved: AppState = (_isDemoInit && _demoParsed?.success)
  ? (_demoParsed.data as AppState)
  : (loadResult?.state ?? DEFAULT_APP_STATE);

export default function App() {
  const [accounts,          setAccounts]          = useState<Account[]>(saved.accounts);
  const [positions,         setPositions]          = useState<Position[]>(saved.positions);
  const [strategy,          setStrategy]          = useState<Strategy>(saved.strategy);
  const [tickerOverrides,   setTickerOverrides]   = useState<Record<string, AssetClass>>(saved.tickerOverrides);
  const [decompositions,    setDecompositions]    = useState<Record<string, FundDecomposition>>(saved.decompositions ?? {});
  const [freeCash,          setFreeCash]          = useState<number>(saved.freeCash ?? 0);
  const [plannedWithdrawal, setPlannedWithdrawal] = useState<number>(saved.plannedWithdrawal ?? 0);
  const [reminder,          setReminder]          = useState<Reminder>(saved.reminder ?? {});
  const [people,            setPeople]            = useState<Person[]>(saved.people ?? []);
  // Locks on linked accounts' positions (not edited yet; #286); carried through
  // so a save never drops overrides that came in with a loaded file.
  const [linkedPositionOverrides, setLinkedPositionOverrides] =
    useState<Record<string, LinkedPositionOverride>>(saved.linkedPositionOverrides ?? {});
  const [linking,           setLinking]           = useState<AppState['linking']>(saved.linking);
  const [activeTab,         setActiveTab]         = useState<Tab>(_linkedReturn ? 'positions' : 'overview');
  const [howItWorksOpen,    setHowItWorksOpen]    = useState(false);
  const [resetConfirmOpen,  setResetConfirmOpen]  = useState(false);
  const [loadError,         setLoadError]         = useState<string | null>(null);
  const [isDemoMode,        setIsDemoMode]        = useState<boolean>(_isDemoInit);
  // Returning users (saved state already on this device) and the ?demo deep
  // link both skip the marketing landing page and go straight to the app
  // (#147). First-run users with nothing saved still see it. So do signed-in
  // users (or a stored session still loading) on a browser with nothing saved:
  // their portfolio comes from the account, not the guest landing (#272).
  const [showLanding,      setShowLanding]       = useState(
    // A kept-aside unreadable save also skips it, so its banner is seen (#323).
    !_isDemoInit && loadResult === null && !hasUnreadableState() && getSessionState().status === 'guest',
  );
  const [restoredFromBackup, setRestoredFromBackup] = useState<number | null>(
    loadResult?.source === 'backup' ? (loadResult.backupTs ?? Date.now()) : null,
  );
  // Another tab saved after this one loaded; this tab's autosave is paused until the user chooses (#332).
  const [staleTab, setStaleTab] = useState(false);
  // The saved state could not be read; a copy of it is kept aside (#323).
  const [unreadableKept, setUnreadableKept] = useState<boolean>(() => hasUnreadableState());
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(
    loadResult !== null ? new Date() : null,
  );
  // Beta banner dismissal is remembered persistently (plain localStorage flag,
  // separate from the AppState schema/rebalancer-v1 slot) so it stays gone
  // across sessions once dismissed (#152).
  const [betaBannerDismissed, setBetaBannerDismissed] = useState<boolean>(
    () => localStorage.getItem(BETA_BANNER_DISMISSED_KEY) === '1',
  );
  const dismissBetaBanner = useCallback(() => {
    localStorage.setItem(BETA_BANNER_DISMISSED_KEY, '1');
    setBetaBannerDismissed(true);
  }, []);

  const loadFileRef = useRef<HTMLInputElement>(null);
  const tabRefs = useRef<Record<Tab, HTMLButtonElement | null>>({} as Record<Tab, HTMLButtonElement | null>);

  /** WAI-ARIA tabs pattern with roving tabindex — only the active tab is
   *  tabbable. Both orientations are handled so the same routine drives the
   *  vertical desktop rail (ArrowUp/Down) and the horizontal mobile tab bar
   *  (ArrowLeft/Right); Home/End and wrap apply to both. */
  function handleTabKeyDown(e: React.KeyboardEvent, index: number) {
    let next = index;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown')     next = (index + 1) % TABS.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp')   next = (index - 1 + TABS.length) % TABS.length;
    else if (e.key === 'Home')                               next = 0;
    else if (e.key === 'End')                                next = TABS.length - 1;
    else return;
    e.preventDefault();
    const nextTab = TABS[next].id;
    setActiveTab(nextTab);
    tabRefs.current[nextTab]?.focus();
  }

  const stateRef = useRef({ accounts, positions, strategy, tickerOverrides, decompositions, freeCash, plannedWithdrawal, reminder, people, linkedPositionOverrides, linking, isDemoMode });
  useEffect(() => {
    stateRef.current = { accounts, positions, strategy, tickerOverrides, decompositions, freeCash, plannedWithdrawal, reminder, people, linkedPositionOverrides, linking, isDemoMode };
  }, [accounts, positions, strategy, tickerOverrides, decompositions, freeCash, plannedWithdrawal, reminder, people, linkedPositionOverrides, linking, isDemoMode]);

  // Signed-in mode only (no-op for guests and in demo mode): also save the
  // portfolio to the account and follow other devices' saves (src/sync/).
  const session = useSession();
  const signedIn = session.status === 'signedIn';
  const sync = usePortfolioSync({
    isDemoMode,
    getState: () => {
      const s = stateRef.current;
      return buildState(s.accounts, s.positions, s.strategy, s.tickerOverrides, s.decompositions, s.freeCash, s.plannedWithdrawal, s.reminder, s.people, s.linkedPositionOverrides, s.linking);
    },
    applyState,
  });

  // What the engine and every view use: for each account, the newer of its manual
  // and synced sets. `positions` holds manual sets only.
  const linked = useLinkedData({
    portfolioId: sync.snapshot?.portfolioId ?? null, remoteVersion: sync.snapshot?.remoteVersion ?? 0, isDemoMode, accounts,
  });
  const enginePositions = useMemo(
    () => composePositions({ accounts, positions, linkedPositionOverrides }, linked.holdings, linked.times),
    [accounts, positions, linkedPositionOverrides, linked.holdings, linked.times],
  );

  // Manual rows a newer sync replaced are removed, so they can't come back. Not while
  // a portfolio choice is open, and not when the sync left something out (PR 4 asks).
  const settled = ['synced', 'pending', 'saving'].includes(sync.snapshot?.status ?? '');
  useEffect(() => {
    if (!settled || linked.status !== 'ready') return;
    const gone = replacedRows({ accounts, positions, linkedPositionOverrides }, linked.times, linked.completeIds);
    if (gone.length === 0) return;
    // Pinned: the 5-minute ring would rotate the pre-removal copy out (#313).
    savePinnedBackup(buildState(accounts, positions, strategy, tickerOverrides, decompositions, freeCash, plannedWithdrawal, reminder, people, linkedPositionOverrides, linking));
    // Updaters: another device's version may have arrived since this render.
    // If one has, neither changes; this runs again for the new one.
    setPositions(cur => (cur === positions ? cur.filter(p => !gone.includes(p)) : cur));
    setLinkedPositionOverrides(cur => (cur === linkedPositionOverrides ? moveLocks(cur, gone) : cur));
  }, [settled, linked.status, linked.times, linked.completeIds, accounts, positions, linkedPositionOverrides]);

  // An edit waiting for an answer: only the accounts it changes, worked out again on
  // confirm. If what they show changes meanwhile, it isn't applied.
  const portfolioId = sync.snapshot?.portfolioId ?? null;
  const [pendingEdit, setPendingEdit] = useState<{
    before: Position[]; after: Position[]; portfolioId: string | null; onApplied?: () => void;
  } | null>(null);
  const rowsOf = (ps: Position[], id: string) => ps.filter(p => p.accountId === id);
  function planEdit(before: Position[], after: Position[]) {
    const ids = editedAccounts(before, after);
    const changed = new Set(ids);
    const merged = [...enginePositions.filter(p => !changed.has(p.accountId)), ...after.filter(p => changed.has(p.accountId))];
    return {
      ids,
      blocked: ids.filter(id => linked.unloadedIds.has(id)),
      moved: ids.filter(id => !sameRows(rowsOf(before, id), rowsOf(enginePositions, id))),
      // Edits in place keep the row order.
      edit: editPositions(
        { accounts, positions, linkedPositionOverrides }, linked.times, enginePositions,
        before === enginePositions ? after : merged, Date.now(),
      ),
    };
  }
  function applyEdit(edit: PositionEdit) {
    setPositions(edit.positions);
    setLinkedPositionOverrides(edit.linkedPositionOverrides);
  }
  /** The Positions tab edits what is shown; replacing a synced set asks first. False
   *  when it isn't applied yet: `onApplied` runs if it is. */
  function handleEditPositions(after: Position[], onApplied?: () => void): boolean {
    const { blocked, edit } = planEdit(enginePositions, after);
    const ask = blocked.length + edit.overwrites.length + edit.refused.length + edit.reverts.length > 0;
    if (ask) setPendingEdit({ before: enginePositions, after, portfolioId, onApplied });
    else applyEdit(edit);
    return !ask;
  }
  const plan = pendingEdit && planEdit(pendingEdit.before, pendingEdit.after);
  const accountNames = (ids: string[]) => ids.map(id => accounts.find(a => a.id === id)?.name ?? id).join(', ');
  const editDialog = ((): { title: string; message: string; confirm: string; apply: boolean } | null => {
    if (!plan || !pendingEdit) return null;
    if (pendingEdit.portfolioId !== portfolioId || plan.moved.length > 0) {
      return { title: 'Positions just changed', message: "These positions changed while you were deciding, so your change wasn't applied. Check them and try again.", confirm: 'OK', apply: false };
    }
    if (plan.blocked.length > 0) {
      return { title: "Linked accounts aren't loaded", message: `${accountNames(plan.blocked)} can't be changed until linked accounts load. ${linked.status === 'none' ? 'Sign in and connect to load them.' : 'Try again in a moment.'} Nothing was changed.`, confirm: 'OK', apply: false };
    }
    const { overwrites, refused, reverts } = plan.edit;
    const others = plan.ids.length > refused.length;
    return {
      title: overwrites.length > 0 ? 'Replace synced positions?'
        : reverts.length > 0 ? 'Go back to synced positions?'
        : "Synced positions can't be cleared",
      message: [
        overwrites.length > 0 && `Your change replaces the synced positions in ${accountNames(overwrites)}: the whole account, not just this row. It stays linked, and the next sync with newer data will overwrite your change.`,
        reverts.length > 0 && `Removing every row in ${accountNames(reverts)} shows its synced positions again.`,
        refused.length > 0 && `${accountNames(refused)} is linked, so its positions stay until you unlink it.${others ? ' Your other changes will be applied.' : ''}`,
      ].filter(Boolean).join(' '),
      confirm: overwrites.length > 0 ? 'Replace until next sync' : reverts.length > 0 ? 'Show synced' : others ? 'Apply the rest' : 'OK',
      apply: others,
    };
  })();

  const syncedIds = useMemo(
    () => syncedAccounts({ accounts, positions, linkedPositionOverrides }, linked.times),
    [accounts, positions, linkedPositionOverrides, linked.times],
  );
  const linkedSource = useMemo(
    () => new Map([...linked.times.keys()].map(id => [id, syncedIds.has(id) ? 'synced' : 'manual'] as const)),
    [linked.times, syncedIds],
  );
  const autoSync = linking?.autoSync !== false;
  const link = useLinking({
    userId: sync.active && session.status === 'signedIn' ? session.userId : null,
    portfolioId, householdId: sync.snapshot?.householdId ?? null,
    linked, shown: enginePositions, autoSync, returned: _linkedReturn, saveMapped: sync.saveMapped,
  });
  const notices = linked.data ? resultNotices(linked.data, new Set(accounts.map(a => a.id)), syncedIds, Date.now()) : [];
  /** The user agreed to drop manual rows an incomplete sync replaced. */
  function removeOldRows(id: string) {
    savePinnedBackup(buildState(accounts, positions, strategy, tickerOverrides, decompositions, freeCash, plannedWithdrawal, reminder, people, linkedPositionOverrides, linking));
    const gone = replacedRows({ accounts, positions, linkedPositionOverrides }, linked.times, new Set([id]));
    setPositions(positions.filter(p => !gone.includes(p)));
    setLinkedPositionOverrides(moveLocks(linkedPositionOverrides, gone));
  }

  const didMountRef = useRef(false);

  useEffect(() => {
    if (!didMountRef.current) { didMountRef.current = true; return; }
    // Demo state must never reach the primary save slot — the banner promises
    // "Your saved data is untouched" (#112). Persistence resumes when the user
    // exits demo mode (the banner dismiss restores the saved portfolio; Load /
    // Reset replace it explicitly).
    if (isDemoMode) return;
    const next = buildState(accounts, positions, strategy, tickerOverrides, decompositions, freeCash, plannedWithdrawal, reminder, people, linkedPositionOverrides, linking);
    // Paused until the user picks Reload or Keep this tab's (#332), unless this tab
    // has since arrived at the same state (e.g. both tabs received the same sync).
    if (staleTab) {
      if (stateMatchesStored(next)) { acknowledgeRevision(); setStaleTab(false); }
      return;
    }
    if (saveState(next) === 'conflict') { setStaleTab(true); return; }
    sync.schedule(next);
    setLastSavedAt(new Date());
  }, [accounts, positions, strategy, tickerOverrides, decompositions, freeCash, plannedWithdrawal, reminder, people, linkedPositionOverrides, linking, isDemoMode, staleTab]);

  useEffect(() => {
    const id = setInterval(() => {
      const s = stateRef.current;
      // Same guard as the primary autosave: demo state must not rotate the
      // real portfolio out of the 3-slot backup ring (#112). Unchanged or default
      // state is skipped too, so idle time can't fill the ring with copies (#313).
      if (s.isDemoMode || isStateStale()) return;
      saveIntervalBackup(buildState(s.accounts, s.positions, s.strategy, s.tickerOverrides, s.decompositions, s.freeCash, s.plannedWithdrawal, s.reminder, s.people, s.linkedPositionOverrides, s.linking));
    }, 5 * 60 * 1000);
    return () => clearInterval(id);
  }, []);

  // Another tab saved: pause this tab's autosave and ask, rather than overwrite it (#332).
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (!isForeignSaveEvent(e)) return;
      const s = stateRef.current;
      // The other tab saved what this tab already has: nothing to resolve.
      if (stateMatchesStored(buildState(s.accounts, s.positions, s.strategy, s.tickerOverrides, s.decompositions, s.freeCash, s.plannedWithdrawal, s.reminder, s.people, s.linkedPositionOverrides, s.linking))) {
        acknowledgeRevision();
        return;
      }
      setStaleTab(true);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  function keepThisTabsVersion() {
    acknowledgeRevision();
    setStaleTab(false);
    const s = stateRef.current;
    if (!s.isDemoMode) saveState(buildState(s.accounts, s.positions, s.strategy, s.tickerOverrides, s.decompositions, s.freeCash, s.plannedWithdrawal, s.reminder, s.people, s.linkedPositionOverrides, s.linking));
  }

  const result = useMemo(
    () => rebalance(accounts, enginePositions, strategy, tickerOverrides, decompositions, freeCash, plannedWithdrawal),
    [accounts, enginePositions, strategy, tickerOverrides, decompositions, freeCash, plannedWithdrawal],
  );

  const resolvedTrades = useMemo(() => {
    const classify = makeClassifier(tickerOverrides);
    if (linked.withheld) return [];
    return resolveTradeVehicles(result.trades, enginePositions, decompositions, classify, strategy.targets);
  }, [linked.withheld, result.trades, enginePositions, decompositions, tickerOverrides, strategy.targets]);

  const unmappedCount = result.flags.filter(f => f.kind === 'UNMAPPED_HOLDING').length;

  const hasAccounts   = accounts.length > 0;
  const hasPositions  = enginePositions.length > 0;
  const allClassified = hasPositions && unmappedCount === 0;

  // ── Drift-from-target summary (Overview "Drift from target" cell) ───────────
  // Max absolute per-class drift (current − target) across every class, plus a
  // count of classes currently out of their rebalance band. Pure derivation from
  // the same currentWeights / targets / tolerance the engine already exposes, so
  // the Overview cell and the Results allocation table agree.
  const driftInfo = useMemo(() => {
    let maxAbs = 0;
    let outOfBand = 0;
    for (const ac of ALL_ASSET_CLASSES) {
      const cur = result.currentWeights[ac] ?? 0;
      const tgt = strategy.targets[ac] ?? 0;
      if (cur === 0 && tgt === 0) continue;
      const dev = Math.abs(cur - tgt);
      if (dev > maxAbs) maxAbs = dev;
      if (dev > effectiveTolerance(ac, strategy)) outOfBand += 1;
    }
    return { maxAbs, outOfBand };
  }, [result.currentWeights, strategy]);

  // ── Allocation-vs-target family rows (Overview table) ───────────────────────
  // Roll the per-class current/target weights up to the five brand families and
  // pair them for the Overview "Allocation vs target" table.
  const familyRows = useMemo(() => {
    const cur = rollupFamilies(result.currentWeights);
    const tgt = rollupFamilies(strategy.targets);
    return ALLOCATION_FAMILIES
      .filter(f => (cur[f] ?? 0) > 0 || (tgt[f] ?? 0) > 0)
      .map(f => ({ family: f, current: cur[f] ?? 0, target: tgt[f] ?? 0 }));
  }, [result.currentWeights, strategy.targets]);

  // ── Rail steps — numbered nav rows with completion/badge state ──────────────
  const railSteps: RailStep[] = [
    { id: 'overview', label: 'Overview', n: '01', done: false },
    { id: 'accounts', label: 'Accounts', n: '02', done: hasAccounts },
    { id: 'positions', label: 'Positions', n: '03', done: hasPositions },
    { id: 'classify', label: 'Classify', n: '04', done: allClassified, warnCount: unmappedCount },
    { id: 'strategy', label: 'Strategy', n: '05', done: hasPositions },
    { id: 'results',  label: 'Results',  n: '06', done: false, infoCount: resolvedTrades.length },
  ];

  // Context-bar status caption per active tab. Warn-colored when the active tab
  // needs attention (e.g. Classify with untagged tickers, mirroring the rail
  // badge). Falls back to a neutral orientation line otherwise.
  const contextStatus = useMemo((): { text: string; warn: boolean } => {
    switch (activeTab) {
      case 'overview':
        if (!hasAccounts) return { text: 'Not started', warn: false };
        if (!hasPositions) return { text: 'Step 2 of 5', warn: false };
        if (unmappedCount > 0) return { text: `${unmappedCount} ticker${unmappedCount !== 1 ? 's' : ''} need tagging`, warn: true };
        return { text: 'Ready for results', warn: false };
      case 'accounts':
        return { text: hasAccounts ? `${accounts.length} account${accounts.length !== 1 ? 's' : ''}` : 'No accounts yet', warn: false };
      case 'positions':
        return { text: hasPositions ? `${enginePositions.length} position${enginePositions.length !== 1 ? 's' : ''}` : 'No positions yet', warn: false };
      case 'classify':
        return unmappedCount > 0
          ? { text: `${unmappedCount} ticker${unmappedCount !== 1 ? 's' : ''} need tagging`, warn: true }
          : { text: 'All tagged', warn: false };
      case 'strategy':
        return { text: 'Target allocation', warn: false };
      case 'results':
        if (linked.withheld) return { text: 'Waiting for linked accounts', warn: true };
        return resolvedTrades.length > 0
          ? { text: `${resolvedTrades.length} trade${resolvedTrades.length !== 1 ? 's' : ''}`, warn: false }
          : { text: 'Within tolerance', warn: false };
    }
  }, [activeTab, hasAccounts, hasPositions, unmappedCount, accounts.length, enginePositions.length, resolvedTrades.length, linked.withheld]);

  const activeTabLabel = TABS.find(t => t.id === activeTab)?.label ?? 'Overview';

  const fmtSavedTime = useCallback((d: Date) =>
    d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }), []);

  /** Replace every state slice from a validated AppState (load, demo, restore). */
  function applyState(s: AppState) {
    setAccounts(s.accounts);
    setPositions(s.positions);
    setStrategy(s.strategy);
    setTickerOverrides(s.tickerOverrides);
    setDecompositions(s.decompositions ?? {});
    setFreeCash(s.freeCash ?? 0);
    setPlannedWithdrawal(s.plannedWithdrawal ?? 0);
    setReminder(s.reminder ?? {});
    setPeople(s.people ?? []);
    setLinkedPositionOverrides(s.linkedPositionOverrides ?? {});
    setLinking(s.linking);
  }

  function handleLoadSample() {
    const parsed = appStateSchema.safeParse(SAMPLE_PORTFOLIO);
    if (!parsed.success) return;
    applyState(parsed.data as AppState);
    setIsDemoMode(true);
  }

  /** Dismissing the demo banner: drop the demo state and put the user's real
   *  (persisted) portfolio back in memory — autosave was suspended for the whole
   *  demo session, so the save slot still holds it (#112). */
  function handleExitDemo() {
    const restored = loadState();
    acknowledgeRevision();
    setStaleTab(false);
    applyState(restored?.state ?? DEFAULT_APP_STATE);
    setIsDemoMode(false);
  }

  function handleDeleteAccount(id: string) {
    setPositions(prev => prev.filter(p => p.accountId !== id));
  }

  function handleSave() {
    saveJson(buildState(accounts, positions, strategy, tickerOverrides, decompositions, freeCash, plannedWithdrawal, reminder, people, linkedPositionOverrides, linking));
  }

  async function handleLoadFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    setLoadError(null);
    const result = await loadJson(file);
    if ('error' in result) { setLoadError(result.error); return; }
    applyState(result);
    // Loading a real portfolio is an explicit exit from demo mode — autosave
    // resumes and persists the loaded file (#112).
    setIsDemoMode(false);
  }

  function handleReset() {
    setResetConfirmOpen(true);
  }

  function confirmReset() {
    setResetConfirmOpen(false);
    clearState();
    setStaleTab(false);
    setUnreadableKept(false);
    setAccounts([]);
    setPositions([]);
    setStrategy(DEFAULT_STRATEGY);
    setTickerOverrides({});
    setDecompositions({});
    setFreeCash(0);
    setPlannedWithdrawal(0);
    setReminder({});
    setPeople([]);
    setLinkedPositionOverrides({});
    setLinking(undefined);
    setActiveTab('accounts');
    setLastSavedAt(null);
    setRestoredFromBackup(null);
    // Reset is an explicit exit from demo mode too (#112).
    setIsDemoMode(false);
  }

  if (showLanding) {
    return (
      <LandingPage
        onEnter={() => setShowLanding(false)}
        onDemo={() => { handleLoadSample(); setShowLanding(false); }}
      />
    );
  }

  const feedbackHref =
    `https://docs.google.com/forms/d/e/1FAIpQLSdG-V4Zq4X-fwal9ThhM4PQSFSwinrFo8fyWpZLCWu7mGXHlA/viewform?usp=pp_url&entry.715582229=${__COMMIT_SHA__}`;

  // Banners relocate directly under the context bar (order: beta, demo,
  // restored, load-error). All dismiss/persistence semantics unchanged — only
  // the mount point moved (#194 stage 2).
  const banners = (
    <>
      {/* Beta banner — dismissible + remembered via a plain localStorage flag,
          separate from the AppState schema, so it stays gone once dismissed. */}
      {!betaBannerDismissed && (
        <div className="flex items-center justify-between gap-3 px-6 py-1.5 border-b border-line-2 bg-paper font-mono text-[11px] text-muted-1">
          <span className="flex items-center gap-2.5 flex-wrap min-w-0">
            <span className="font-semibold tracking-[0.1em] text-accent shrink-0">BETA</span>
            <span>
              Drift is in early beta — {' '}
              <a
                href={feedbackHref}
                target="_blank"
                rel="noopener noreferrer"
                className="text-info underline underline-offset-2 hover:text-brand-ink"
              >
                share your feedback
              </a>
              , it helps a lot.
            </span>
          </span>
          <button
            onClick={dismissBetaBanner}
            aria-label="Dismiss beta banner"
            className="text-muted-3 hover:text-ink flex-shrink-0"
          >
            <IconX size={11} />
          </button>
        </div>
      )}

      {/* Demo mode banner — neutral strip, info tag (#194 kit: the bold
          tracking tag carries the semantic color, not a tinted box). */}
      {isDemoMode && (
        <div className="flex items-center justify-between gap-3 px-6 py-1.5 border-b border-line-2 bg-paper font-mono text-[11px] text-muted-1">
          <span className="flex items-center gap-2.5 min-w-0">
            <span className="font-semibold tracking-[0.1em] text-info shrink-0">DEMO</span>
            <span>Synthetic 5-account sample portfolio. Your saved data is untouched.</span>
          </span>
          <div className="ml-3 flex items-center gap-3 flex-shrink-0">
            <button
              onClick={handleExitDemo}
              className="font-semibold underline underline-offset-2 text-info hover:text-brand-ink"
            >
              Exit demo
            </button>
            <button
              onClick={handleExitDemo}
              aria-label="Exit demo and restore your saved portfolio"
              className="text-muted-3 hover:text-ink"
            >
              <IconX size={11} />
            </button>
          </div>
        </div>
      )}

      {/* Restored-from-backup banner — neutral strip, warn tag; the "recent
          changes may be missing" caution keeps the warn tone. */}
      {restoredFromBackup !== null && (
        <div className="flex items-center justify-between gap-3 px-6 py-1.5 border-b border-line-2 bg-paper font-mono text-[11px] text-muted-1">
          <span className="flex items-center gap-2.5 min-w-0">
            <span className="font-semibold tracking-[0.1em] text-warn shrink-0">RESTORED</span>
            <span>
              Last save couldn't be read — restored from a backup taken{' '}
              {new Date(restoredFromBackup).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
              {', '}
              {new Date(restoredFromBackup).toLocaleDateString([], { month: 'short', day: 'numeric' })}.
              {' '}<span className="text-warn">Recent changes may be missing.</span> Save a copy to preserve what's here.
            </span>
          </span>
          <button
            onClick={() => setRestoredFromBackup(null)}
            aria-label="Dismiss"
            className="text-muted-3 hover:text-ink flex-shrink-0"
          >
            <IconX size={11} />
          </button>
        </div>
      )}

      {/* Another tab saved — this tab's autosave is paused (#332). */}
      {staleTab && !isDemoMode && (
        <div className="flex items-center justify-between gap-3 px-6 py-1.5 border-b border-line-2 bg-paper font-mono text-[11px] text-muted-1">
          <span className="flex items-center gap-2.5 min-w-0">
            <span className="font-semibold tracking-[0.1em] text-warn shrink-0">OUT OF DATE</span>
            <span>
              Drift was changed in another tab, so this tab has stopped saving to avoid overwriting it.
              Reload to pick up the newer version, or keep this tab's version to replace it.
            </span>
          </span>
          <span className="flex items-center gap-3 shrink-0">
            <button onClick={() => window.location.reload()} className="text-ink underline">Reload</button>
            <button onClick={keepThisTabsVersion} className="text-muted-1 underline">Keep this tab's</button>
          </span>
        </div>
      )}

      {/* Unreadable save kept aside (#323). */}
      {unreadableKept && (
        <div className="flex items-center justify-between gap-3 px-6 py-1.5 border-b border-line-2 bg-paper font-mono text-[11px] text-muted-1">
          <span className="flex items-center gap-2.5 min-w-0">
            <span className="font-semibold tracking-[0.1em] text-warn shrink-0">UNREADABLE SAVE</span>
            <span>
              Your last save couldn't be read (it may be from a newer version of Drift). A copy is kept in this browser
              so it isn't lost when new changes save. Download it to keep it.
            </span>
          </span>
          <span className="flex items-center gap-3 shrink-0">
            <button onClick={downloadUnreadableState} className="text-ink underline">Download copy</button>
            <button onClick={() => { discardUnreadableState(); setUnreadableKept(false); }} className="text-muted-1 underline">Discard</button>
          </span>
        </div>
      )}

      {/* Load error — neutral strip, danger tag. */}
      {loadError && (
        <div className="flex items-center justify-between gap-3 px-6 py-1.5 border-b border-line-2 bg-paper font-mono text-[11px] text-muted-1">
          <span className="flex items-center gap-2.5 min-w-0">
            <span className="font-semibold tracking-[0.1em] text-danger shrink-0">ERROR</span>
            <span>{loadError}</span>
          </span>
          <button onClick={() => setLoadError(null)} aria-label="Dismiss" className="text-muted-3 hover:text-ink flex-shrink-0"><IconX size={11} /></button>
        </div>
      )}
    </>
  );

  return (
    // Desktop (md+): the app fills the viewport (h-screen) and the CONTENT
    // COLUMN scrolls, not the page — so the rail (and its footer actions) stay
    // fully visible on long tabs like Results/Strategy. Mobile keeps normal
    // page scroll (no fixed height, no inner scroll region).
    <div className="min-h-screen md:min-h-0 md:h-screen md:overflow-hidden bg-paper flex flex-col md:flex-row">
      {/* Hidden file input for the Load action (shared by rail + mobile). */}
      <input
        ref={loadFileRef}
        type="file"
        accept=".json"
        onChange={handleLoadFile}
        className="hidden"
      />

      {/* ── Left workflow rail (desktop md+) ───────────────────────────────── */}
      <WorkflowRail
        steps={railSteps}
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabRefs={tabRefs}
        onKeyDown={handleTabKeyDown}
        onBackHome={() => setShowLanding(true)}
        onSave={handleSave}
        onLoad={() => loadFileRef.current?.click()}
        onReset={handleReset}
        onHowItWorks={() => setHowItWorksOpen(true)}
      />

      {/* ── Content column ─────────────────────────────────────────────────────
          Desktop: the only scroll region (overflow-y-auto inside the h-screen
          shell) — context bar, banners, panel, and app footer scroll together
          while the rail stays put. Mobile: plain block flow, page scrolls. */}
      <div className="flex-1 flex flex-col min-w-0 min-h-screen md:min-h-0 md:h-full md:overflow-y-auto">

        {/* Mobile top header (< md): compact wordmark + the four actions, so
            the rail's affordances stay reachable on phones (#142). */}
        <div className="md:hidden flex items-center justify-between px-4 py-2.5 bg-white border-b border-line">
          <button
            onClick={() => setShowLanding(true)}
            className="p-0 border-0 bg-transparent cursor-pointer flex items-center"
            title="Back to Drift home"
          >
            <DriftWordmark height={26} />
          </button>
          <div className="flex items-center gap-1.5">
            <AccountMenu placement="header" />
            <button
              onClick={handleSave}
              title="Save portfolio as JSON"
              aria-label="Save portfolio as JSON"
              className="inline-flex items-center justify-center text-muted-1 bg-white border border-line rounded-md p-1.5 hover:border-muted-2 hover:text-ink transition-colors"
            >
              <IconDownload size={14} />
            </button>
            <button
              onClick={() => loadFileRef.current?.click()}
              title="Load portfolio from JSON"
              aria-label="Load portfolio from JSON"
              className="inline-flex items-center justify-center text-muted-1 bg-white border border-line rounded-md p-1.5 hover:border-muted-2 hover:text-ink transition-colors"
            >
              <IconUpload size={14} />
            </button>
            <button
              onClick={handleReset}
              title="Clear all data"
              aria-label="Clear all data"
              className="inline-flex items-center justify-center text-muted-2 bg-white border border-line rounded-md p-1.5 hover:border-danger-hover-border hover:text-danger transition-colors"
            >
              <IconX size={14} />
            </button>
            <button
              onClick={() => setHowItWorksOpen(true)}
              title="How Drift works"
              aria-label="How it works"
              className="inline-flex items-center justify-center text-info bg-info-bg border border-info-border rounded-md p-1.5 hover:bg-brand-100 transition-colors"
            >
              <IconInfo size={14} />
            </button>
          </div>
        </div>

        {/* Mobile horizontal scrollable tab bar (< md) — the legacy #142 pattern.
            Its own tablist with mtab-* ids so it doesn't collide with the rail's
            canonical tab-* ids that the panel's aria-labelledby references. */}
        <nav
          className="md:hidden flex gap-0 overflow-x-auto no-scrollbar bg-white border-b border-line"
          role="tablist"
          aria-label="Workflow sections"
        >
          {TABS.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                role="tab"
                id={`mtab-${tab.id}`}
                aria-selected={active}
                aria-controls={`panel-${tab.id}`}
                tabIndex={active ? 0 : -1}
                onClick={() => setActiveTab(tab.id)}
                className={`px-4 py-2.5 text-sm font-medium border-b-2 transition-colors whitespace-nowrap shrink-0
                  ${active
                    ? tab.id === 'results'
                      ? 'border-accent text-accent-ink'
                      : 'border-brand-600 text-brand-600'
                    : 'border-transparent text-muted-2 hover:text-ink hover:border-line'
                  }`}
              >
                {tab.label}
                {tab.id === 'classify' && unmappedCount > 0 && (
                  <span className="ml-1.5 font-mono bg-warn-bg text-warn text-[11px] font-semibold px-1.5 py-0.5 rounded-full">
                    {unmappedCount}
                  </span>
                )}
                {tab.id === 'results' && resolvedTrades.length > 0 && (
                  <span className={`ml-1.5 font-mono text-[11px] font-semibold px-1.5 py-0.5 rounded-full ${
                    active ? 'bg-accent-50 text-accent-ink' : 'bg-info-bg text-info'
                  }`}>
                    {resolvedTrades.length}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* ── Context bar (46px) ───────────────────────────────────────────── */}
        <div className="flex items-center justify-between gap-3 px-6 h-[46px] bg-white border-b border-line flex-none">
          <span className="flex items-baseline gap-2.5 min-w-0">
            <span className="text-[15px] font-semibold tracking-tight text-brand-ink truncate">{activeTabLabel}</span>
            <span className={`font-mono text-[10px] tracking-[.12em] uppercase truncate ${contextStatus.warn ? 'text-warn' : 'text-muted-3'}`}>
              {contextStatus.text}
            </span>
          </span>
          <span className="flex items-center gap-3.5 flex-none">
            {result.householdValue > 0 && (
              <span className="font-mono text-[13px] font-medium text-brand-ink tabular-nums">
                {fmtUsd(result.householdValue)}
              </span>
            )}
            {lastSavedAt && (accounts.length > 0 || positions.length > 0) && (
              <span
                className="inline-flex items-center gap-1.5 font-mono text-[11px] text-muted-2 tabular-nums"
                title={`Last saved at ${lastSavedAt.toLocaleTimeString()}`}
              >
                <span className="w-1.5 h-1.5 rounded-full bg-ok flex-none" />
                Saved {fmtSavedTime(lastSavedAt)}
              </span>
            )}
            <SyncStatusBadge sync={sync} />
          </span>
        </div>

        {/* ── Banners (relocated under the context bar) ────────────────────── */}
        <LinkedNotice linked={linked} />
        {banners}

        {/* ── Panel content ────────────────────────────────────────────────── */}
        <main
          className="flex-1 px-5 md:px-6 py-[18px] md:py-5"
          role="tabpanel"
          id={`panel-${activeTab}`}
          aria-labelledby={`tab-${activeTab}`}
        >
          {activeTab === 'overview' && (
            <OverviewPanel
              accounts={accounts}
              positions={enginePositions}
              unmappedCount={unmappedCount}
              householdValue={result.householdValue}
              driftMaxAbs={driftInfo.maxAbs}
              driftOutOfBand={driftInfo.outOfBand}
              familyRows={familyRows}
              onNavigate={(tab) => setActiveTab(tab as Tab)}
            />
          )}
          {activeTab === 'accounts' && (
            <AccountsPanel
              accounts={accounts}
              setAccounts={setAccounts}
              people={people}
              setPeople={setPeople}
              onDeleteAccount={handleDeleteAccount}
              freeCash={freeCash}
              setFreeCash={setFreeCash}
              plannedWithdrawal={plannedWithdrawal}
              setPlannedWithdrawal={setPlannedWithdrawal}
              onLoadSample={handleLoadSample}
            />
          )}
          {activeTab === 'positions' && (
            <PositionsPanel
              accounts={accounts}
              positions={enginePositions}
              setPositions={handleEditPositions}
              linkedSource={linkedSource}
              linkedCard={link.available && (
                <LinkedAccountsCard
                  linking={link}
                  linked={linked}
                  portfolioId={portfolioId}
                  accounts={accounts}
                  positions={positions}
                  synced={syncedIds}
                  autoSync={autoSync}
                  setAutoSync={on => setLinking({ autoSync: on })}
                  removeOldRows={removeOldRows}
                />
              )}
            />
          )}
          {activeTab === 'classify' && (
            <ClassifyPanel
              accounts={accounts}
              positions={enginePositions}
              flags={result.flags}
              tickerOverrides={tickerOverrides}
              setTickerOverrides={setTickerOverrides}
              decompositions={decompositions}
              setDecompositions={setDecompositions}
            />
          )}
          {activeTab === 'strategy' && (
            <StrategyPanel
              strategy={strategy}
              setStrategy={setStrategy}
              accounts={accounts}
              currentWeights={result.currentWeights}
              // Intentionally the NOMINAL projected view, not result.taxAdjusted.projectedWeights.
              // The compare bars show the stated target (pre-tax) against the nominal allocation
              // the engine must hold to hit that target in after-tax dollars — i.e. the gross-up.
              // result.taxAdjusted.projectedWeights is the after-tax projected view, which by
              // construction converges back onto strategy.targets, so wiring it here would collapse
              // the two bars into one. Verified as-designed against issue #7; do not "fix" to
              // taxAdjusted.projectedWeights (audit finding m11 / issue #125).
              taxAdjustedTargetWeights={result.taxAdjusted ? result.projectedWeights : undefined}
            />
          )}
          {activeTab === 'results' && linked.withheld && (
            <p className="text-[13px] text-muted-1">Results needs your linked accounts. It will show once they load.</p>
          )}
          {activeTab === 'results' && !linked.withheld && <LinkedWarnings notices={notices} />}
          {activeTab === 'results' && !linked.withheld && (
            <ResultsPanel
              result={result}
              accounts={accounts}
              resolvedTrades={resolvedTrades}
              freeCash={freeCash}
              plannedWithdrawal={plannedWithdrawal}
              reminder={reminder}
              setReminder={setReminder}
              onSave={handleSave}
            />
          )}
        </main>

        {/* ── Footer ───────────────────────────────────────────────────────── */}
        <footer className="flex items-center justify-between gap-3 px-6 py-2.5 border-t border-line bg-white font-mono text-[10.5px] text-muted-3 flex-none">
          <span>© {new Date().getFullYear()} Drift · <FooterPrivacyNote /></span>
          <span className="flex items-center gap-4">
            <a
              href={feedbackHref}
              target="_blank"
              rel="noopener noreferrer"
              className="underline underline-offset-2 hover:text-muted-1"
            >
              Share feedback
            </a>
            <span>Not investment advice</span>
            {__IS_RELEASE__ ? (
              (__APP_VERSION__ && __APP_VERSION__ !== '0.0.0') && (
                <span>v{__APP_VERSION__}{__COMMIT_SHA__ && __COMMIT_SHA__ !== 'unknown' ? ` (${__COMMIT_SHA__})` : ''}</span>
              )
            ) : (
              // #200: non-release builds (local dev, PR previews, `main`) must
              // never claim a release version — show the SHA only, tagged "dev".
              <span>dev{__COMMIT_SHA__ && __COMMIT_SHA__ !== 'unknown' ? ` (${__COMMIT_SHA__})` : ''}</span>
            )}
          </span>
        </footer>
      </div>

      <HowItWorksDrawer open={howItWorksOpen} onClose={() => setHowItWorksOpen(false)} />

      <ConfirmDialog
        open={resetConfirmOpen}
        title="Clear all data?"
        message={
          signedIn
            ? 'This clears all accounts, positions, and strategy settings from your Drift account, on every device you use, not just this one. This cannot be undone.'
            : 'This clears all accounts, positions, and strategy settings. This cannot be undone.'
        }
        confirmLabel={signedIn ? 'Clear everywhere' : 'Reset'}
        destructive
        onConfirm={confirmReset}
        onCancel={() => setResetConfirmOpen(false)}
      />

      <ConfirmDialog
        open={editDialog !== null}
        title={editDialog?.title ?? ''}
        message={editDialog?.message ?? ''}
        confirmLabel={editDialog?.confirm ?? 'OK'}
        onConfirm={() => { if (plan && editDialog?.apply) { applyEdit(plan.edit); pendingEdit?.onApplied?.(); } setPendingEdit(null); }}
        onCancel={() => setPendingEdit(null)}
      />

      <SyncDialogs sync={sync} />
    </div>
  );
}
