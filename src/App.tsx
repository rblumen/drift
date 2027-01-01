// src/App.tsx — Drift branded shell
// Brand changes vs original:
//   • DriftWordmark (height=32) replaces tile Logo
//   • Active tab: brand-600 (Anchor Blue) replaces indigo-600
//   • Demo banner: brand-50/200/800 replaces indigo-50/200/800
//   • Results tab badge: brand-100/700 replaces indigo-100/700
//   • "How it works" hover: brand-200/brand-50 replaces indigo-200/indigo-50
import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import type { Position } from './engine/types';
import { rebalance } from './engine/rebalance';
import { resolveTradeVehicles } from './engine/resolve';
import { makeClassifier } from './engine/classify';
import { withBuiltinBlends } from './data/totalInternationalFunds';
import { OverviewPanel } from './ui/OverviewPanel';
import { AccountsPanel } from './ui/AccountsPanel';
import { ClassifyPanel } from './ui/ClassifyPanel';
import { StrategyPanel } from './ui/StrategyPanel';
import { ResultsPanel } from './ui/ResultsPanel';
import { AlertsSettings } from './ui/alerts/AlertsSettings';
import { HistoryCard } from './ui/alerts/HistoryCard';
import { useAlerts } from './sync/useAlerts';
import { fmtUsd, rollupFamilies, ALLOCATION_FAMILIES } from './ui/fmt';
import { HowItWorksDrawer } from './ui/HowItWorksDrawer';
import { Modal } from './ui/Modal';
import { btnGhost } from './ui/buttons';
import { ConfirmDialog } from './ui/ConfirmDialog';
import { LandingPage } from './ui/LandingPage';
import { WorkflowRail, type RailStep } from './ui/WorkflowRail';
import { AppBanners } from './ui/shell/AppBanners';
import { ReportProblemDialog } from './ui/support/ReportProblemDialog';
import { AppFooter, ContextBar, MobileHeader, MobileTabBar, TABS, type Tab } from './ui/shell/AppChrome';
import {
  buildState, clearState, DEFAULT_APP_STATE, saveJson, loadJson,
  loadState, saveState, saveIntervalBackup, savePinnedBackup, type AppState,
  acknowledgeRevision, isStateStale, isForeignSaveEvent, stateMatchesStored, hasUnsavedEdits, noteSavedState,
  hasUnreadableState, downloadUnreadableState, discardUnreadableState,
} from './store';
import { appStateSchema } from './ingest/schema';
import { emptyAppState, usePortfolioState } from './usePortfolioState';
import SAMPLE_PORTFOLIO from './data/sample-portfolio.json';
import {
  composePositions, editedAccounts, editPositions, exportState, moveLocks, replacedRows, sameRows, syncedAccounts, type PositionEdit,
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
import { getSessionState, isLeavingAccount, useSession } from './sync/session';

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
  // The saved portfolio, in one reducer (#329). linkedPositionOverrides holds the
  // locks on linked accounts' positions (#286); it is carried through so a save
  // never drops overrides that came in with a loaded file.
  const portfolio = usePortfolioState(saved);
  const replaceState = portfolio.replace;
  const {
    setAccounts, setPositions, setStrategy, setTickerOverrides, setDecompositions, setFreeCash,
    setPlannedWithdrawal, setReminder, setPeople, setLinkedPositionOverrides, setLinking,
  } = portfolio;
  const state = portfolio.state;
  const {
    accounts, positions, strategy, tickerOverrides, decompositions, freeCash, plannedWithdrawal,
    reminder, people, linkedPositionOverrides, linking,
  } = state;
  const [activeTab,         setActiveTab]         = useState<Tab>(_linkedReturn ? 'accounts' : 'overview');
  // Back from the connection portal: the Accounts screen opens on linking, once.
  // Leaving the screen ends it, so a later visit doesn't reopen Add holdings.
  const [linkReturn, setLinkReturn] = useState(_linkedReturn);
  if (linkReturn && activeTab !== 'accounts') setLinkReturn(false);
  const [howItWorksOpen,    setHowItWorksOpen]    = useState(false);
  const [reportOpen,        setReportOpen]        = useState(false);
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

  /** WAI-ARIA tabs pattern with roving tabindex for the desktop rail — only the
   *  active tab is tabbable; arrows (either orientation), Home/End and wrap. The
   *  mobile tab bar (MobileTabBar) handles its own keys. */
  function handleTabKeyDown(e: React.KeyboardEvent, index: number) {
    let next: number;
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

  const stateRef = useRef({ state, isDemoMode });
  useEffect(() => {
    stateRef.current = { state, isDemoMode };
  }, [state, isDemoMode]);

  // Signed-in mode only (no-op for guests and in demo mode): also save the
  // portfolio to the account and follow other devices' saves (src/sync/).
  const session = useSession();
  const signedIn = session.status === 'signedIn';
  const sync = usePortfolioSync({
    isDemoMode,
    getState: () => buildState(stateRef.current.state),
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
  // a portfolio choice is open, and not when the sync left something out or came back empty (the card asks, #335).
  const settled = ['synced', 'pending', 'saving'].includes(sync.snapshot?.status ?? '');
  useEffect(() => {
    if (!settled || linked.status !== 'ready') return;
    const gone = replacedRows({ accounts, positions, linkedPositionOverrides }, linked.times, linked.completeIds);
    if (gone.length === 0) return;
    // Pinned: the 5-minute ring would rotate the pre-removal copy out (#313).
    savePinnedBackup(buildState(state));
    // Updaters: another device's version may have arrived since this render.
    // If one has, neither changes; this runs again for the new one.
    setPositions(cur => (cur === positions ? cur.filter(p => !gone.includes(p)) : cur));
    setLinkedPositionOverrides(cur => (cur === linkedPositionOverrides ? moveLocks(cur, gone) : cur));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- re-runs only when the sync result or the rows it may replace change; `state` is read just for the pinned backup, and adding it would re-run on every edit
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
  /** The Accounts screen edits what is shown; replacing a synced set asks first. False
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
  // Drift alerts and history (spec §5.13, §5.14): signed-in mode only. Guests have no portfolio ID, so nothing is asked.
  const alerts = useAlerts(sync.active && session.status === 'signedIn' && !isDemoMode ? portfolioId : null);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const notices = linked.data ? resultNotices(linked.data, new Set(accounts.map(a => a.id)), syncedIds, Date.now()) : [];
  /** The user agreed to drop manual rows an incomplete sync replaced. */
  function removeOldRows(id: string) {
    savePinnedBackup(buildState(state));
    const gone = replacedRows({ accounts, positions, linkedPositionOverrides }, linked.times, new Set([id]));
    setPositions(positions.filter(p => !gone.includes(p)));
    setLinkedPositionOverrides(moveLocks(linkedPositionOverrides, gone));
  }

  const didMountRef = useRef(false);

  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      // Nothing is written on mount, but what was just loaded is this tab's saved
      // baseline: until it is edited, the tab has nothing unsaved (#332).
      if (!isDemoMode) noteSavedState(buildState(state));
      return;
    }
    // Demo state must never reach the primary save slot — the banner promises
    // "Your saved data is untouched" (#112). Persistence resumes when the user
    // exits demo mode (the banner dismiss restores the saved portfolio; Load /
    // Reset replace it explicitly).
    if (isDemoMode) return;
    // The session ended and the page is reloading: its data was just removed (#318).
    if (isLeavingAccount()) return;
    const next = buildState(state);
    // Paused until the user picks Reload or Keep this tab's (#332), unless this tab
    // has since arrived at the same state (e.g. both tabs received the same sync).
    if (staleTab) {
      if (stateMatchesStored(next)) { acknowledgeRevision(); setStaleTab(false); }
      return;
    }
    if (saveState(next) === 'conflict') { setStaleTab(true); return; }
    sync.schedule(next);
    setLastSavedAt(new Date());
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `sync` is a new object each render; depending on it would re-save and re-schedule a sync on every render
  }, [state, isDemoMode, staleTab]);

  useEffect(() => {
    const id = setInterval(() => {
      const s = stateRef.current;
      // Same guard as the primary autosave: demo state must not rotate the
      // real portfolio out of the 3-slot backup ring (#112). Unchanged or default
      // state is skipped too, so idle time can't fill the ring with copies (#313).
      if (s.isDemoMode || isLeavingAccount() || isStateStale()) return;
      saveIntervalBackup(buildState(s.state));
    }, 5 * 60 * 1000);
    return () => clearInterval(id);
  }, []);

  // Another tab saved (#332). A tab with nothing unsaved takes the newer state
  // quietly; one with its own unsaved changes pauses autosave and asks, rather
  // than overwrite either side.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (!isForeignSaveEvent(e)) return;
      const s = stateRef.current;
      const mine = buildState(s.state);
      // The other tab saved what this tab already has: nothing to resolve.
      if (stateMatchesStored(mine)) {
        acknowledgeRevision();
        return;
      }
      // Demo mode suspends saving, so its state is never "unsaved work" to keep
      // or replace here; leaving the demo loads the saved portfolio anyway.
      if (!s.isDemoMode && !isLeavingAccount() && !hasUnsavedEdits(mine)) {
        const loaded = loadState();
        // Only a readable primary save is adopted. A cleared or unreadable one
        // falls through to the banner so the person decides.
        if (loaded?.source === 'primary') {
          acknowledgeRevision();
          replaceState(loaded.state);
          return;
        }
      }
      setStaleTab(true);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [replaceState]);

  function keepThisTabsVersion() {
    acknowledgeRevision();
    setStaleTab(false);
    const s = stateRef.current;
    if (!s.isDemoMode) saveState(buildState(s.state));
  }

  // The user's fund splits plus the built-in ones for known total-international
  // funds they haven't decided about (#417). Only the user's own are stored.
  const fundSplits = useMemo(
    () => withBuiltinBlends(decompositions, tickerOverrides),
    [decompositions, tickerOverrides],
  );

  const result = useMemo(
    () => rebalance(accounts, enginePositions, strategy, tickerOverrides, fundSplits, freeCash, plannedWithdrawal),
    [accounts, enginePositions, strategy, tickerOverrides, fundSplits, freeCash, plannedWithdrawal],
  );

  const resolvedTrades = useMemo(() => {
    const classify = makeClassifier(tickerOverrides);
    if (linked.withheld) return [];
    return resolveTradeVehicles(result.trades, enginePositions, fundSplits, classify, strategy.targets, strategy.minTradeUsd);
  }, [linked.withheld, result.trades, enginePositions, fundSplits, tickerOverrides, strategy.targets, strategy.minTradeUsd]);

  const unmappedCount = result.flags.filter(f => f.kind === 'UNMAPPED_HOLDING').length;

  const hasAccounts   = accounts.length > 0;
  const hasPositions  = enginePositions.length > 0;
  const allClassified = hasPositions && unmappedCount === 0;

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
    // Accounts and their holdings are one step (#355): done once something is held.
    { id: 'accounts', label: 'Accounts', n: '02', done: hasPositions },
    { id: 'classify', label: 'Classify', n: '03', done: allClassified, warnCount: unmappedCount },
    { id: 'strategy', label: 'Strategy', n: '04', done: hasPositions },
    { id: 'results',  label: 'Results',  n: '05', done: false, infoCount: resolvedTrades.length },
  ];

  // Context-bar status caption per active tab. Warn-colored when the active tab
  // needs attention (e.g. Classify with untagged tickers, mirroring the rail
  // badge). Falls back to a neutral orientation line otherwise.
  const contextStatus = useMemo((): { text: string; warn: boolean } => {
    switch (activeTab) {
      case 'overview':
        if (!hasAccounts) return { text: 'Not started', warn: false };
        if (!hasPositions) return { text: 'No holdings yet', warn: false };
        if (unmappedCount > 0) return { text: `${unmappedCount} ticker${unmappedCount !== 1 ? 's' : ''} need tagging`, warn: true };
        return { text: 'Ready for results', warn: false };
      case 'accounts':
        if (!hasAccounts) return { text: 'No accounts yet', warn: false };
        return {
          text: `${accounts.length} account${accounts.length !== 1 ? 's' : ''} · ${
            hasPositions ? `${enginePositions.length} position${enginePositions.length !== 1 ? 's' : ''}` : 'no positions yet'}`,
          warn: false,
        };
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

  /** Replace the whole portfolio from a validated AppState (load, demo, restore, sync). */
  function applyState(s: AppState) {
    portfolio.replace(s);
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

  // The portfolio as shown, for a problem report's optional snapshot (§5.9):
  // the same contents as a saved file. Null while linked holdings are loading,
  // so a snapshot never misses them.
  const reportPortfolio = useCallback(
    () => (linked.withheld ? null : exportState(buildState(state), enginePositions)),
    [linked.withheld, state, enginePositions],
  );

  function handleSave() {
    // The file holds what the app shows, so wait for linked holdings (#401).
    if (linked.withheld) {
      setLoadError("Linked accounts haven't loaded, so the file would be missing their holdings. Nothing was saved. Try again in a moment.");
      return;
    }
    setLoadError(null);
    saveJson(exportState(buildState(state), enginePositions));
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
    applyState(emptyAppState());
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

  // Banners relocate directly under the context bar (order: beta, demo,
  // restored, load-error). All dismiss/persistence semantics unchanged — only
  // the mount point moved (#194 stage 2).
  const banners = (
    <AppBanners
      betaBannerDismissed={betaBannerDismissed}
      onDismissBeta={dismissBetaBanner}
      isDemoMode={isDemoMode}
      onExitDemo={handleExitDemo}
      restoredFromBackup={restoredFromBackup}
      onDismissRestored={() => setRestoredFromBackup(null)}
      staleTab={staleTab}
      onReload={() => window.location.reload()}
      onKeepThisTab={keepThisTabsVersion}
      unreadableKept={unreadableKept}
      onDownloadUnreadable={downloadUnreadableState}
      onDiscardUnreadable={() => { discardUnreadableState(); setUnreadableKept(false); }}
      loadError={loadError}
      onDismissLoadError={() => setLoadError(null)}
    />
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
        onAlerts={alerts.available ? () => setAlertsOpen(true) : undefined}
      />

      {/* ── Content column ─────────────────────────────────────────────────────
          Desktop: the only scroll region (overflow-y-auto inside the h-screen
          shell) — context bar, banners, panel, and app footer scroll together
          while the rail stays put. Mobile: plain block flow, page scrolls. */}
      <div className="flex-1 flex flex-col min-w-0 min-h-screen md:min-h-0 md:h-full md:overflow-y-auto">

        <MobileHeader
          onBackHome={() => setShowLanding(true)}
          onSave={handleSave}
          onLoad={() => loadFileRef.current?.click()}
          onReset={handleReset}
          onHowItWorks={() => setHowItWorksOpen(true)}
          onAlerts={alerts.available ? () => setAlertsOpen(true) : undefined}
        />

        <MobileTabBar
          activeTab={activeTab}
          onSelect={setActiveTab}
          unmappedCount={unmappedCount}
          tradeCount={resolvedTrades.length}
        />

        <ContextBar
          title={activeTabLabel}
          status={contextStatus}
          value={result.householdValue > 0 ? fmtUsd(result.householdValue) : null}
          savedAt={lastSavedAt && (accounts.length > 0 || positions.length > 0)
            ? { label: fmtSavedTime(lastSavedAt), title: `Last saved at ${lastSavedAt.toLocaleTimeString()}` }
            : null}
          syncBadge={<SyncStatusBadge sync={sync} />}
        />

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
              driftMaxAbs={result.driftSummary.maxDrift}
              driftOutOfBand={result.driftSummary.outOfBandCount}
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
              positions={enginePositions}
              setPositions={handleEditPositions}
              addAccounts={created => setAccounts(prev => [...prev, ...created])}
              linkedSource={linkedSource}
              startOnLink={linkReturn}
              linkSource={link.available ? (
                <LinkedAccountsCard
                  view="add"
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
              ) : undefined}
              connections={link.available && (
                <LinkedAccountsCard
                  view="connections"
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
              alertCta={alerts.available ? { on: alerts.alert?.enabled === true, open: () => setAlertsOpen(true) } : undefined}
            />
          )}
          {activeTab === 'results' && !linked.withheld && alerts.available && portfolioId !== null && (
            <div className="mt-10"><HistoryCard portfolioId={portfolioId} alert={alerts.alert} /></div>
          )}
        </main>

        <AppFooter onReportProblem={() => setReportOpen(true)} />
      </div>

      <ReportProblemDialog
        open={reportOpen}
        onClose={() => setReportOpen(false)}
        userId={signedIn && session.status === 'signedIn' && !isDemoMode ? session.userId : null}
        tab={activeTab}
        portfolio={reportPortfolio}
      />

      <HowItWorksDrawer open={howItWorksOpen} onClose={() => setHowItWorksOpen(false)} />

      {alertsOpen && alerts.available && (
        <Modal
          titleId="alerts-title"
          title="Drift alerts"
          onClose={() => setAlertsOpen(false)}
          cardClassName="max-w-2xl max-h-[calc(100vh-2rem)] overflow-y-auto"
          actions={<button type="button" className={btnGhost} onClick={() => setAlertsOpen(false)}>Close</button>}
        >
          <AlertsSettings alerts={alerts} />
        </Modal>
      )}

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
