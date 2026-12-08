// @vitest-environment jsdom
//
// #326 — Overview and Results must report the same drift. Both now read the
// engine's driftSummary. Before the fix, the bundled sample portfolio (default
// targets: FIXED_INCOME, DEVELOPED_INTL and ALTERNATIVES held at the parent level)
// showed "5 classes out of band" on Overview but "3 classes out of band" on
// Results, because Results skipped parent classes.
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import SAMPLE from '../data/sample-portfolio.json';
import { appStateSchema } from '../ingest/schema';
import type { AppState } from '../store';
import { rebalance } from '../engine/rebalance';
import { resolveTradeVehicles } from '../engine/resolve';
import { makeClassifier } from '../engine/classify';
import { OverviewPanel } from './OverviewPanel';
import { ResultsPanel } from './ResultsPanel';

function screens(plannedWithdrawal: number) {
  // Same cast App.tsx applies to the bundled sample (schema-valid).
  const s = appStateSchema.parse(SAMPLE) as AppState;
  const result = rebalance(s.accounts, s.positions, s.strategy, s.tickerOverrides, s.decompositions, s.freeCash, plannedWithdrawal);
  const resolved = resolveTradeVehicles(result.trades, s.positions, s.decompositions, makeClassifier(s.tickerOverrides), s.strategy.targets);
  // Overview props exactly as App.tsx wires them.
  const overview = renderToStaticMarkup(
    <OverviewPanel
      accounts={s.accounts} positions={s.positions} unmappedCount={0} householdValue={result.householdValue}
      driftMaxAbs={result.driftSummary.maxDrift} driftOutOfBand={result.driftSummary.outOfBandCount}
      familyRows={[]} onNavigate={() => {}}
    />,
  );
  const results = renderToStaticMarkup(
    <ResultsPanel
      result={result} accounts={s.accounts} resolvedTrades={resolved}
      freeCash={s.freeCash} plannedWithdrawal={plannedWithdrawal}
      reminder={{}} setReminder={() => {}} onSave={() => {}}
    />,
  );
  return { overview, results, result };
}

const outOfBand = (html: string) => html.match(/(\d+) class(?:es)? out of band/)?.[1];

describe('Overview and Results drift agree (#326)', () => {
  it('sample portfolio: both screens count the same out-of-band classes, parents included', () => {
    const { overview, results, result } = screens(0);
    expect(outOfBand(overview)).toBe('5');
    expect(outOfBand(results)).toBe('5');
    expect(result.driftSummary.classes.filter(c => c.outOfBand).map(c => c.assetClass))
      .toEqual(expect.arrayContaining(['FIXED_INCOME', 'ALTERNATIVES']));
  });

  it('sample portfolio in drawdown: both screens agree', () => {
    const { overview, results } = screens(20_000);
    expect(outOfBand(results)).toBe(outOfBand(overview));
  });
});
