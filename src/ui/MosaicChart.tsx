// src/ui/MosaicChart.tsx — holdings by account × asset-class family (issue #277).
//
// A mosaic (Marimekko) chart. The whole block is the household: each account is
// a row whose height is its share of the household, and each row is split into
// family segments whose width is that family's share of the account. So the
// area of a cell is its dollars. Two blocks sit side by side, current holdings
// and holdings after the recommended trades, so the change in where each class
// lives is visible, which the household-level views can't show.

import type { CSSProperties, ReactNode } from 'react';
import type { Account, AssetClass } from '../engine/types';
import { accountBucket, accountSatisfiesTarget } from '../engine/placementHierarchy';
import { FAMILY_COLOR, FAMILY_LABEL, FAMILY_OF, fmtPct, fmtUsd } from './fmt';
import type { AllocationFamily } from './fmt';
import { HelpTip } from './HelpBox';

const FAMILY_ORDER: AllocationFamily[] = ['US', 'INTL', 'EM', 'BONDS', 'ALTS', 'CASH'];

export type TaxGroup = 'TAXABLE' | 'TAX_DEFERRED' | 'TAX_FREE' | 'OTHER';
const GROUP_ORDER: TaxGroup[] = ['TAXABLE', 'TAX_DEFERRED', 'TAX_FREE', 'OTHER'];
const GROUP_LABEL: Record<TaxGroup, string> = {
  TAXABLE: 'Taxable', TAX_DEFERRED: 'Tax-deferred', TAX_FREE: 'Tax-free', OTHER: 'Other',
};

export interface MosaicRow {
  id: string;
  name: string;
  group: TaxGroup;
  /** Dollars by family, current holdings. */
  before: Record<AllocationFamily, number>;
  /** Dollars by family, after the recommended trades. */
  after: Record<AllocationFamily, number>;
}

type ByClass = Partial<Record<AssetClass, number>>;

function taxGroup(type: Account['type']): TaxGroup {
  if (accountBucket(type) === 'TAXABLE') return 'TAXABLE';
  if (accountSatisfiesTarget(type, 'TAX_DEFERRED')) return 'TAX_DEFERRED';
  if (accountSatisfiesTarget(type, 'TAX_FREE')) return 'TAX_FREE';
  return 'OTHER';
}

function byFamily(byClass: ByClass | undefined): Record<AllocationFamily, number> {
  const out: Record<AllocationFamily, number> = { US: 0, INTL: 0, EM: 0, BONDS: 0, ALTS: 0, CASH: 0 };
  for (const [ac, v] of Object.entries(byClass ?? {})) {
    const fam = FAMILY_OF[ac];
    // A projected bucket can sit a few cents below zero; a cell can't.
    if (fam && v && v > 0) out[fam] += v;
  }
  return out;
}

const sum = (r: Record<AllocationFamily, number>) => FAMILY_ORDER.reduce((s, f) => s + r[f], 0);

/**
 * One row per account that holds anything before or after, grouped by tax
 * treatment (taxable, tax-deferred, tax-free, other) and, within a group,
 * largest first.
 */
export function buildMosaicRows(
  accounts: ReadonlyArray<Pick<Account, 'id' | 'name' | 'type'>>,
  before: Record<string, ByClass>,
  after: Record<string, ByClass>,
): MosaicRow[] {
  const rows = accounts
    .map(a => ({
      id: a.id, name: a.name, group: taxGroup(a.type),
      before: byFamily(before[a.id]), after: byFamily(after[a.id]),
    }))
    .filter(r => sum(r.before) > 0.005 || sum(r.after) > 0.005);
  const size = (r: MosaicRow) => Math.max(sum(r.before), sum(r.after));
  return rows.sort((x, y) =>
    GROUP_ORDER.indexOf(x.group) - GROUP_ORDER.indexOf(y.group) || size(y) - size(x) || x.name.localeCompare(y.name));
}

// Chart height shared out among the rows. A small account still gets MIN_ROW so
// it can be seen and hovered; its true share is in the label and the tooltip.
const CHART_HEIGHT = 250;
const MIN_ROW = 16;
const ROW_GAP = 2;
// Between tax-treatment groups: enough to end the bracket, not a blank row.
const GROUP_GAP = 5;
// A cell shows its label only when it is big enough to hold one.
const LABEL_MIN_SHARE = 0.14;
// Extra room between the Current and After blocks, so they read as two charts.
const SIDE_GAP = 28;

type Side = 'before' | 'after';
const SIDE_TITLE: Record<Side, string> = { before: 'Current', after: 'After trades' };
const WHEN: Record<Side, string> = { before: 'now', after: 'after trades' };

const cellText: CSSProperties = { fontSize: 10, lineHeight: 1 };
const quiet: CSSProperties = { fontSize: '10.5px', color: '#9ca3af' };

/** The left gutter (tax group, account name) and the two sides, on one grid.
 *  `across` fills both chart columns instead, e.g. the legend. */
function Frame({ group, label, before, after, across, height, style }: {
  group?: ReactNode; label?: ReactNode; before?: ReactNode; after?: ReactNode; across?: ReactNode;
  height?: number; style?: CSSProperties;
}) {
  return (
    <div
      className="grid"
      style={{ gridTemplateColumns: 'minmax(44px, 0.34fr) minmax(48px, 0.5fr) minmax(0, 1fr) minmax(0, 1fr)', columnGap: 8, height, ...style }}
    >
      <div className="min-w-0">{group}</div>
      <div className="min-w-0 flex flex-col justify-center">{label}</div>
      {across !== undefined ? (
        <div className="min-w-0" style={{ gridColumn: '3 / span 2' }}>{across}</div>
      ) : (
        <>
          <div className="min-w-0 h-full">{before}</div>
          <div className="min-w-0 h-full" style={{ paddingLeft: SIDE_GAP - 8 }}>{after}</div>
        </>
      )}
    </div>
  );
}

/** One account's row for one side: family segments, width by share of the account. */
function AccountBand({ row, side, household, rowTotal, idPrefix = 'mosaic' }: {
  row: MosaicRow; side: Side; household: number; rowTotal: number; idPrefix?: string;
}) {
  const values = row[side];
  const total = sum(values);
  // The row is sized for the larger of the two sides; a side that is smaller
  // (money moved out) is drawn shorter inside it.
  const heightPct = rowTotal > 0 ? (total / rowTotal) * 100 : 0;
  return (
    <div className="h-full flex items-start" data-testid={`${idPrefix}-${side}-${row.id}`}>
      <div className="flex w-full overflow-hidden rounded-[3px]" style={{ height: `${heightPct}%`, gap: 1 }}>
        {FAMILY_ORDER.filter(f => values[f] > 0.005).map(f => {
          const share = values[f] / total;
          const tip = `${row.name} · ${FAMILY_LABEL[f]} ${WHEN[side]}: ${fmtUsd(values[f])} · ${fmtPct(share)} of the account · ${fmtPct(household > 0 ? values[f] / household : 0)} of the household`;
          return (
            <div
              key={f}
              title={tip}
              data-family={f}
              className="h-full overflow-hidden flex items-center justify-center font-mono text-white"
              style={{ width: `${share * 100}%`, background: FAMILY_COLOR[f], ...cellText }}
            >
              {share >= LABEL_MIN_SHARE && (
                <span className="truncate px-1">{FAMILY_LABEL[f]} {fmtPct(share, 0)}</span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Rows are accounts, grouped by tax treatment with the group named at the left. */
function ByAccount({ rows, totals }: { rows: MosaicRow[]; totals: Record<Side, number> }) {
  const rowTotals = rows.map(r => Math.max(sum(r.before), sum(r.after)));
  const grand = rowTotals.reduce((s, v) => s + v, 0);
  const groups = GROUP_ORDER.map(g => ({ g, idx: rows.map((r, i) => (r.group === g ? i : -1)).filter(i => i >= 0) }))
    .filter(x => x.idx.length > 0);
  return (
    <div>
      <Frame
        style={{ ...quiet, paddingBottom: 5 }}
        label={(
          // What the caption used to say, on demand: hover for the browser
          // tooltip, or click the "?" (which also works on touch).
          <span className="flex items-center gap-1" title={HOW_TO_READ}>
            Accounts
            <HelpTip dir="up">{HOW_TO_READ}</HelpTip>
          </span>
        )}
        before={SIDE_TITLE.before}
        after={SIDE_TITLE.after}
      />
      {/* The drawing is hidden from screen readers; the table below has the numbers. */}
      <div aria-hidden="true">
      {groups.map(({ g, idx }, gi) => (
        <div key={g} className="relative" style={{ marginTop: gi === 0 ? 0 : GROUP_GAP }}>
          {/* The group name sits in the left gutter beside its accounts, with a
              rule down the group's height, so it costs no row of its own. */}
          <div
            className="absolute left-0 top-0 bottom-0 flex items-center font-mono uppercase text-muted-3 overflow-hidden"
            style={{ width: 'calc((100% - 24px) * 0.34 / 2.84)', minWidth: 44, fontSize: 9.5, letterSpacing: '.04em', lineHeight: 1.25, borderLeft: '2px solid #dfe4ea', paddingLeft: 5 }}
            title={GROUP_LABEL[g]}
            data-testid={`mosaic-group-${g}`}
          >
            {/* Phones get a short name in a narrower face: the gutter is ~44px there. */}
            <span className="hidden sm:inline">{GROUP_LABEL[g]}</span>
            <span className="sm:hidden font-sans normal-case whitespace-nowrap" style={{ letterSpacing: 0 }} aria-hidden="true">{GROUP_SHORT[g]}</span>
          </div>
          {idx.map((i, k) => {
            const r = rows[i];
            const height = Math.max(MIN_ROW, Math.round((rowTotals[i] / grand) * CHART_HEIGHT));
            return (
              <Frame
                key={r.id}
                height={height}
                style={{ marginTop: k === 0 ? 0 : ROW_GAP }}
                label={(
                  <div
                    className="min-w-0 flex flex-col"
                    style={{ fontSize: 11.5, lineHeight: 1.15, color: '#4b5563' }}
                    title={`${r.name}: ${fmtUsd(sum(r.before))} now, ${fmtUsd(sum(r.after))} after trades`}
                  >
                    <span className="truncate" style={{ fontWeight: 500 }}>{r.name}</span>
                    {height >= 30 && (
                      <span className="font-mono tabular-nums" style={{ fontSize: 10, color: '#9ca3af' }}>
                        {fmtPct(totals.before > 0 ? sum(r.before) / totals.before : 0)}
                      </span>
                    )}
                  </div>
                )}
                before={<AccountBand row={r} side="before" household={totals.before} rowTotal={rowTotals[i]} />}
                after={<AccountBand row={r} side="after" household={totals.after} rowTotal={rowTotals[i]} />}
              />
            );
          })}
        </div>
      ))}
      </div>
    </div>
  );
}

// Phone layout: the two sides stack, and each account's name runs across the
// full width above its row. A side gutter can't hold a name at this width: three
// accounts at one brokerage all truncate to the same few letters.
const STACK_HEIGHT = 190;
const SIDES: Side[] = ['before', 'after'];

function Stacked({ rows, totals }: { rows: MosaicRow[]; totals: Record<Side, number> }) {
  const groups = GROUP_ORDER.map(g => ({ g, members: rows.filter(r => r.group === g) })).filter(x => x.members.length > 0);
  return (
    <div>
      {SIDES.map((side, si) => (
        <div key={side} style={{ marginTop: si === 0 ? 0 : 14 }} data-testid={`mosaic-stack-${side}`}>
          <div className="flex items-center gap-1" style={{ ...quiet, fontSize: 11.5, fontWeight: 600, color: '#4b5563', paddingBottom: 4 }}>
            {SIDE_TITLE[side]}
            {si === 0 && <span title={HOW_TO_READ}><HelpTip dir="up">{HOW_TO_READ}</HelpTip></span>}
          </div>
          <div aria-hidden="true">
            {groups.map(({ g, members }, gi) => (
              <div key={g} style={{ marginTop: gi === 0 ? 0 : GROUP_GAP, borderLeft: '2px solid #dfe4ea', paddingLeft: 6 }}>
                {members.filter(r => sum(r[side]) > 0.005).map((r, k) => {
                  const total = sum(r[side]);
                  const share = totals[side] > 0 ? total / totals[side] : 0;
                  return (
                    <div key={r.id} style={{ marginTop: k === 0 ? 0 : 3 }}>
                      <div className="flex items-baseline gap-1.5" style={{ fontSize: 11, lineHeight: 1.35, color: '#4b5563' }}>
                        <span className="truncate" style={{ fontWeight: 500 }} data-testid={`mosaic-stack-name-${side}-${r.id}`}>{r.name}</span>
                        <span className="font-mono tabular-nums shrink-0" style={{ fontSize: 10, color: '#9ca3af' }}>{fmtPct(share)}</span>
                        {k === 0 && (
                          <span className="ml-auto shrink-0 font-mono text-muted-3" style={{ fontSize: 9, letterSpacing: '.04em', textTransform: 'uppercase' }}>
                            {GROUP_LABEL[g]}
                          </span>
                        )}
                      </div>
                      <div style={{ height: Math.max(MIN_ROW, Math.round(share * STACK_HEIGHT)) }}>
                        <AccountBand row={r} side={side} household={totals[side]} rowTotal={total} idPrefix="mosaic-stack" />
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/** The household as one bar per side, classes in the same order as the mosaic. */
function TotalBar({ rows, side, families, total, idPrefix = 'mosaic-total' }: {
  rows: MosaicRow[]; side: Side; families: AllocationFamily[]; total: number; idPrefix?: string;
}) {
  return (
    <div className="flex w-full overflow-hidden rounded-[3px]" style={{ height: 20, gap: 1 }} data-testid={`${idPrefix}-${side}`}>
      {families.map(f => {
        const v = rows.reduce((s, r) => s + r[side][f], 0);
        if (v <= 0.005 || total <= 0) return null;
        const share = v / total;
        return (
          <div
            key={f}
            data-family={f}
            title={`Household · ${FAMILY_LABEL[f]} ${WHEN[side]}: ${fmtUsd(v)} · ${fmtPct(share)} of the household`}
            className="h-full overflow-hidden flex items-center justify-center font-mono text-white"
            style={{ width: `${share * 100}%`, background: FAMILY_COLOR[f], ...cellText }}
          >
            {share >= 0.09 && <span className="truncate px-1">{fmtPct(share, 0)}</span>}
          </div>
        );
      })}
    </div>
  );
}

const GROUP_SHORT: Record<TaxGroup, string> = { TAXABLE: 'Taxable', TAX_DEFERRED: 'Deferred', TAX_FREE: 'Tax-free', OTHER: 'Other' };

const HOW_TO_READ = "Each row is an account. Its height is its share of the household, and each segment's width is that class's share of the account, so area is dollars. Very small accounts are drawn slightly taller than their share so they stay visible. The bars at the bottom are the household as a whole.";

export function MosaicChart({ rows }: { rows: MosaicRow[] }) {
  const totals: Record<Side, number> = {
    before: rows.reduce((s, r) => s + sum(r.before), 0),
    after: rows.reduce((s, r) => s + sum(r.after), 0),
  };
  const families = FAMILY_ORDER.filter(f => rows.some(r => r.before[f] > 0.005 || r.after[f] > 0.005));

  if (rows.length === 0 || Math.max(totals.before, totals.after) <= 0) return null;

  const bar = (side: Side) => <TotalBar rows={rows} side={side} families={families} total={totals[side]} />;

  const legend = (
    <div
      className="flex flex-wrap items-center justify-center py-2 border-y"
      style={{ columnGap: 14, rowGap: 4, fontSize: 11.5, color: '#4b5563', borderColor: '#f1f3f6' }}
    >
      {families.map(f => (
        <span key={f} className="flex items-center gap-1.5">
          <span className="shrink-0" style={{ width: 9, height: 9, borderRadius: 2, background: FAMILY_COLOR[f] }} />
          {FAMILY_LABEL[f]}
        </span>
      ))}
    </div>
  );

  return (
    <div className="w-full" style={{ maxWidth: 780 }}>
      {/* Wide screens: the two sides side by side, names in a left gutter. */}
      <div className="hidden sm:block" data-testid="mosaic-wide">
        <ByAccount rows={rows} totals={totals} />

        {/* The legend sits between the mosaic and the household bars, centred on
            the two charts rather than on the card. */}
        <Frame style={{ margin: '10px 0' }} across={<div data-testid="mosaic-legend">{legend}</div>} />

        <div aria-hidden="true">
          <Frame
            label={<span style={{ fontSize: 11.5, color: '#4b5563', fontWeight: 500 }}>Household</span>}
            before={bar('before')}
            after={bar('after')}
          />
        </div>
      </div>

      {/* Phones: the sides stack and each name gets the full width. */}
      <div className="sm:hidden" data-testid="mosaic-narrow">
        <Stacked rows={rows} totals={totals} />
        <div style={{ margin: '10px 0' }}>{legend}</div>
        <div aria-hidden="true" style={{ fontSize: 11, color: '#4b5563' }}>
          <div style={{ fontWeight: 500, paddingBottom: 3 }}>Household</div>
          {SIDES.map(side => (
            <div key={side} className="flex items-center gap-2" style={{ marginTop: 3 }}>
              <span className="shrink-0" style={{ width: 78, ...quiet }}>{SIDE_TITLE[side]}</span>
              <TotalBar rows={rows} side={side} families={families} total={totals[side]} idPrefix="mosaic-stack-total" />
            </div>
          ))}
        </div>
      </div>

      {/* The same numbers as a table, for screen readers. The wrapper carries
          sr-only: a table ignores the 1px width and would widen the page. */}
      <div className="sr-only"><table>
        <caption>Holdings by account and asset class, now and after the recommended trades</caption>
        <thead>
          <tr>
            <th scope="col">Account</th>
            <th scope="col">Tax treatment</th>
            {families.map(f => <th key={f} scope="col">{FAMILY_LABEL[f]} now</th>)}
            {families.map(f => <th key={f} scope="col">{FAMILY_LABEL[f]} after trades</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.id}>
              <th scope="row">{r.name}</th>
              <td>{GROUP_LABEL[r.group]}</td>
              {families.map(f => <td key={f}>{fmtUsd(r.before[f])}</td>)}
              {families.map(f => <td key={f}>{fmtUsd(r.after[f])}</td>)}
            </tr>
          ))}
        </tbody>
      </table></div>
    </div>
  );
}
