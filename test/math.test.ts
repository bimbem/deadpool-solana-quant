import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeAmmSlippage,
  computeAmmSlippageBps,
  computeAuthorityGate,
  computeMaxClipUsd,
  computeTrackMetrics,
  gradeWalletExecution,
  runCohortBacktest,
} from '../src/core/math.ts';
import { getSampleBacktestCohort } from '../src/core/sample-data.ts';
import { POOL_STATUS, STRATEGY_IDS } from '../src/core/types.ts';

test('AMM constant-product slippage follows deltaX / (R_usd/2 + deltaX)', () => {
  // Pool liquidity = $200,000 -> one-side reserve = $100,000
  // Trade = $10,000 -> 10000 / 110000 = 0.090909...
  const ratio = computeAmmSlippage(10_000, 200_000);
  assert.ok(Math.abs(ratio - 10_000 / 110_000) < 1e-12);
  assert.equal(computeAmmSlippageBps(10_000, 200_000), 909.09);

  assert.equal(computeAmmSlippage(0, 200_000), 0);
  assert.equal(computeAmmSlippage(5_000, 0), 1);
});

test('computeMaxClipUsd analytically enforces slippage <= maxSlippageBps', () => {
  const reserveUsd = 1_450_000;
  const capBps = 35;
  const maxClip = computeMaxClipUsd(reserveUsd, capBps);
  const realizedBps = computeAmmSlippageBps(maxClip, reserveUsd);
  assert.ok(realizedBps <= capBps + 0.01, `Expected <= ${capBps} bps, got ${realizedBps}`);
  assert.ok(realizedBps >= capBps - 0.1);
});

test('computeTrackMetrics calculates accurate drawdown, win rate, and Sharpe ratio', () => {
  const metrics = computeTrackMetrics({
    label: 'Test',
    initialCapitalUsd: 10_000,
    equitySeries: [10_000, 11_000, 9_900, 12_000],
    tradeGrossPnls: [1000, -1100, 2100],
    tradeSlippageCosts: [50, 50, 50],
    tradeFeeCosts: [10, 10, 10],
    tradeNetPnls: [940, -1160, 2040],
    periodsPerYear: 365,
  });

  // Peak 11000 -> trough 9900 => 10% max drawdown
  assert.equal(metrics.maxDrawdownPct, 10);
  assert.equal(metrics.totalReturnPct, 20);
  assert.equal(metrics.tradeCount, 3);
  assert.ok(Math.abs(metrics.winRatePct - 66.7) < 0.1);
  assert.ok(metrics.sharpeRatio > 0);
});

test('runCohortBacktest exposes survivorship bias and reconciles equity across all 3 strategies', () => {
  const strategies = [
    STRATEGY_IDS.LIQUIDITY_BREAKOUT,
    STRATEGY_IDS.MEAN_REVERSION_PULLBACK,
    STRATEGY_IDS.HOLDER_VELOCITY_ACCUMULATION,
  ];

  for (const strategy of strategies) {
    const cohort = getSampleBacktestCohort('day', 'all');
    const out = runCohortBacktest(cohort, {
      strategy,
      timeframe: 'day',
      tradeSizeUsd: 2500,
      poolFeeBps: 30,
      initialCapitalUsd: 25_000,
      applyAuthorityGate: true,
    });

    assert.ok(out.survivorPools > 0);
    assert.ok(out.deadOrRuggedPools > 0);
    assert.ok(
      out.survivorshipBiasAlphaInflationPct > 0,
      `Expected positive survivorship alpha inflation for ${strategy}`,
    );
    assert.ok(
      out.tracks.naiveSurvivorOnly.finalEquityUsd > out.tracks.deadPoolNetReality.finalEquityUsd,
    );
    assert.ok(
      out.tracks.deadPoolRiskGated.finalEquityUsd >= out.tracks.deadPoolNetReality.finalEquityUsd,
    );

    // Exact reconciliation between equity curve end and summed trade net PnL
    const realityDiff = Math.abs(
      out.tracks.deadPoolNetReality.finalEquityUsd -
        (25_000 + out.tracks.deadPoolNetReality.totalNetPnlUsd),
    );
    assert.ok(realityDiff < 0.1, `Expected exact equity reconciliation, diff=${realityDiff}`);
  }
});

test('computeAuthorityGate flags active mint/freeze authority and high top-10 holder concentration', () => {
  const cohort = getSampleBacktestCohort('day', 'all');
  const rugged = cohort.filter((p) => p.status !== POOL_STATUS.SURVIVOR);
  assert.equal(rugged.length, 3);

  for (const trap of rugged) {
    const gate = computeAuthorityGate(trap, 2500);
    assert.equal(gate.blocked, true, `Expected ${trap.pair} to be blocked by authority/concentration gate`);
    assert.ok(gate.reasons.length >= 1);
  }
});

test('gradeWalletExecution distinguishes tight execution from heavy MEV bleed', () => {
  assert.equal(gradeWalletExecution(8.5, 0, 10).grade, 'A+');
  assert.equal(gradeWalletExecution(18.0, 0, 10).grade, 'A');
  assert.equal(gradeWalletExecution(42.0, 1, 10).grade, 'B');
  assert.equal(gradeWalletExecution(155.0, 3, 10).grade, 'D');
  assert.equal(gradeWalletExecution(240.0, 4, 10).grade, 'F');
});
