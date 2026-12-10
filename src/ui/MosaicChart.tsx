// src/ui/MosaicChart.tsx — holdings by account × asset-class family (issue #277).
//
// A mosaic (Marimekko) chart. The whole block is the household: each account is
// a row whose height is its share of the household, and each row is split into
// family segments whose width is that family's share of the account. So the
// area of a cell is its dollars. Two blocks sit side by side, current holdings
// and holdings after the recommended trades, so the change in where each class
// lives is visible, which the household-level views can't show.

import type { Account, AssetClass } from '../engine/types';
import { accountBucket, accountSatisfiesTarget } from '../engine/placementHierarchy';
import { FAMILY_COLOR, FAMILY_LABEL, FAMILY_OF, fmtPct, fmtUsd } from './fmt';
import type { AllocationFamily } from './fmt';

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
// A cell shows its label only when it is wide enough to hold one.
const LABEL_MIN_SHARE = 0.14;

function Block({ row, side, household, rowTotal }: {
  row: MosaicRow; side: 'before' | 'after'; household: number; rowTotal: number;
}) {
  const values = row[side];
  const total = sum(values);
  const when = side === 'before' ? 'now' : 'after trades';
  // The row is sized for the larger of the two sides; a side that is smaller
  // (money moved out) is drawn shorter inside it.
  const heightPct = rowTotal > 0 ? (total / rowTotal) * 100 : 0;
  return (
    <div className="h-full flex items-start" data-testid={`mosaic-${side}-${row.id}`}>
      <div className="flex w-full overflow-hidden rounded-[3px]" style={{ height: `${heightPct}%`, gap: 1 }}>
        {FAMILY_ORDER.filter(f => values[f] > 0.005).map(f => {
          const share = values[f] / total;
          const tip = `${row.name} · ${FAMILY_LABEL[f]} ${when}: ${fmtUsd(values[f])} · ${fmtPct(share)} of the account · ${fmtPct(household > 0 ? values[f] / household : 0)} of the household`;
          return (
            <div
              key={f}
              title={tip}
              data-family={f}
              className="h-full overflow-hidden flex items-center justify-center font-mono text-white"
              style={{ width: `${share * 100}%`, background: FAMILY_COLOR[f], fontSize: 10, lineHeight: 1 }}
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

export function MosaicChart({ rows }: { rows: MosaicRow[] }) {
  const beforeTotal = rows.reduce((s, r) => s + sum(r.before), 0);
  const afterTotal = rows.reduce((s, r) => s + sum(r.after), 0);
  const rowTotals = rows.map(r => Math.max(sum(r.before), sum(r.after)));
  const grand = rowTotals.reduce((s, v) => s + v, 0);
  const families = FAMILY_ORDER.filter(f => rows.some(r => r.before[f] > 0.005 || r.after[f] > 0.005));
  const cols = 'minmax(64px, 0.55fr) minmax(0, 1fr) minmax(0, 1fr)';

  if (rows.length === 0 || grand <= 0) return null;

  return (
    <div className="w-full" style={{ maxWidth: 760 }}>
      <div className="grid items-end pb-1.5" style={{ gridTemplateColumns: cols, columnGap: 12, fontSize: '10.5px', color: '#9ca3af' }}>
        <span>Account · share of household</span>
        <span>Current</span>
        <span>After trades</span>
      </div>

      <div aria-hidden="true">
        {rows.map((r, i) => {
          const newGroup = i === 0 || rows[i - 1].group !== r.group;
          const share = rowTotals[i] / grand;
          const height = Math.max(MIN_ROW, Math.round(share * CHART_HEIGHT));
          return (
            <div key={r.id}>
              {newGroup && (
                <div
                  className="font-mono uppercase text-muted-3"
                  style={{ fontSize: 9.5, letterSpacing: '.06em', padding: i === 0 ? '0 0 3px' : '8px 0 3px' }}
                >
                  {GROUP_LABEL[r.group]}
                </div>
              )}
              <div
                className="grid"
                style={{ gridTemplateColumns: cols, columnGap: 12, height, marginBottom: ROW_GAP }}
              >
                <div
                  className="min-w-0 flex flex-col justify-center"
                  style={{ fontSize: 11.5, lineHeight: 1.15, color: '#4b5563' }}
                  title={`${r.name}: ${fmtUsd(sum(r.before))} now, ${fmtUsd(sum(r.after))} after trades`}
                >
                  <span className="truncate" style={{ fontWeight: 500 }}>{r.name}</span>
                  {height >= 30 && (
                    <span className="font-mono tabular-nums" style={{ fontSize: 10, color: '#9ca3af' }}>
                      {fmtPct(beforeTotal > 0 ? sum(r.before) / beforeTotal : 0)}
                    </span>
                  )}
                </div>
                <Block row={r} side="before" household={beforeTotal} rowTotal={rowTotals[i]} />
                <Block row={r} side="after" household={afterTotal} rowTotal={rowTotals[i]} />
              </div>
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center mt-3" style={{ columnGap: 14, rowGap: 4, fontSize: 11.5, color: '#4b5563' }}>
        {families.map(f => (
          <span key={f} className="flex items-center gap-1.5">
            <span className="shrink-0" style={{ width: 9, height: 9, borderRadius: 2, background: FAMILY_COLOR[f] }} />
            {FAMILY_LABEL[f]}
          </span>
        ))}
      </div>
      <div className="mt-2" style={{ fontSize: '11.5px', color: '#8a94a1', lineHeight: 1.5 }}>
        Each row is an account: its height is its share of the household, and each segment's width is
        that class's share of the account, so area is dollars. Compare the two blocks to see what the
        trades move between accounts. Very small accounts are drawn slightly taller than their share so
        they stay visible.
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
