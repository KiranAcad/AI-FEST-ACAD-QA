/**
 * Run Comparator — Diffs two analysis runs to show new/resolved/regressed failures.
 *
 * Compares runs by test name, highlighting:
 * - New failures (appeared in run B but not A)
 * - Resolved failures (present in A but not B)
 * - Regressions (category worsened between A and B)
 * - Category shifts (root cause changed)
 */

import { AnalysisReport, FailureAnalysis, RootCauseCategory } from '../types.js';

// ─── Category Severity Ranking ──────────────────────────────────────────────
// Lower number = less severe. Used to detect regressions vs improvements.

const CATEGORY_SEVERITY: Record<RootCauseCategory, number> = {
  'Locator/Selector Issue': 2,
  'Timing/Sync Issue': 3,
  'Test Data Issue': 4,
  'Environment/Infra Issue': 5,
  'Test Script Bug': 3,
  'Application Bug': 6,
  'Unknown/Needs Manual Review': 1,
};

// ─── Types ──────────────────────────────────────────────────────────────────

export interface ComparisonResult {
  /** Run A metadata */
  runA: { runId: string; timestamp: string; totalTests: number; totalFailures: number };
  /** Run B metadata */
  runB: { runId: string; timestamp: string; totalTests: number; totalFailures: number };
  /** Tests that failed in B but not in A */
  newFailures: FailureAnalysis[];
  /** Tests that failed in A but not in B (fixed) */
  resolvedFailures: FailureAnalysis[];
  /** Tests that failed in both but category got worse in B */
  regressions: CategoryShift[];
  /** Tests that failed in both but category changed (not necessarily worse) */
  categoryShifts: CategoryShift[];
  /** Tests that failed in both with same category (stable failures) */
  stableFailures: string[];
  /** Aggregate summary stats */
  summary: ComparisonSummary;
}

export interface CategoryShift {
  testName: string;
  fromCategory: RootCauseCategory;
  toCategory: RootCauseCategory;
  fromConfidence: string;
  toConfidence: string;
  severityDelta: number; // positive = worsened, negative = improved
}

export interface ComparisonSummary {
  passRateA: number;
  passRateB: number;
  passRateDelta: number; // B - A (positive = improved)
  failureCountDelta: number; // B - A (positive = more failures)
  newFailureCount: number;
  resolvedCount: number;
  regressionCount: number;
  verdict: 'improved' | 'regressed' | 'stable' | 'mixed';
}

// ─── Comparison Engine ──────────────────────────────────────────────────────

/**
 * Compare two analysis runs and produce a structured diff.
 */
export function compareRuns(
  runA: AnalysisReport & { runId?: string },
  runB: AnalysisReport & { runId?: string }
): ComparisonResult {
  const mapA = new Map<string, FailureAnalysis>();
  const mapB = new Map<string, FailureAnalysis>();

  for (const a of runA.analyses) {
    mapA.set(a.testName, a);
  }
  for (const b of runB.analyses) {
    mapB.set(b.testName, b);
  }

  const newFailures: FailureAnalysis[] = [];
  const resolvedFailures: FailureAnalysis[] = [];
  const regressions: CategoryShift[] = [];
  const categoryShifts: CategoryShift[] = [];
  const stableFailures: string[] = [];

  // Find new failures (in B but not A)
  for (const [testName, analysisB] of mapB) {
    if (!mapA.has(testName)) {
      newFailures.push(analysisB);
    }
  }

  // Find resolved failures (in A but not B)
  for (const [testName, analysisA] of mapA) {
    if (!mapB.has(testName)) {
      resolvedFailures.push(analysisA);
    }
  }

  // Find category shifts and regressions (in both A and B)
  for (const [testName, analysisB] of mapB) {
    const analysisA = mapA.get(testName);
    if (!analysisA) continue;

    if (analysisA.category === analysisB.category) {
      stableFailures.push(testName);
    } else {
      const severityA = CATEGORY_SEVERITY[analysisA.category] || 0;
      const severityB = CATEGORY_SEVERITY[analysisB.category] || 0;
      const severityDelta = severityB - severityA;

      const shift: CategoryShift = {
        testName,
        fromCategory: analysisA.category,
        toCategory: analysisB.category,
        fromConfidence: analysisA.confidence,
        toConfidence: analysisB.confidence,
        severityDelta,
      };

      categoryShifts.push(shift);

      if (severityDelta > 0) {
        regressions.push(shift);
      }
    }
  }

  // Build summary
  const passRateA = runA.totalTests > 0
    ? ((runA.totalTests - runA.totalFailures) / runA.totalTests) * 100
    : 0;
  const passRateB = runB.totalTests > 0
    ? ((runB.totalTests - runB.totalFailures) / runB.totalTests) * 100
    : 0;
  const passRateDelta = passRateB - passRateA;
  const failureCountDelta = runB.totalFailures - runA.totalFailures;

  let verdict: ComparisonSummary['verdict'] = 'stable';
  if (passRateDelta > 5 && regressions.length === 0) {
    verdict = 'improved';
  } else if (passRateDelta < -5 || regressions.length > 2) {
    verdict = 'regressed';
  } else if (newFailures.length > 0 && resolvedFailures.length > 0) {
    verdict = 'mixed';
  }

  return {
    runA: {
      runId: runA.runId || runA.timestamp,
      timestamp: runA.timestamp,
      totalTests: runA.totalTests,
      totalFailures: runA.totalFailures,
    },
    runB: {
      runId: runB.runId || runB.timestamp,
      timestamp: runB.timestamp,
      totalTests: runB.totalTests,
      totalFailures: runB.totalFailures,
    },
    newFailures,
    resolvedFailures,
    regressions,
    categoryShifts,
    stableFailures,
    summary: {
      passRateA: parseFloat(passRateA.toFixed(1)),
      passRateB: parseFloat(passRateB.toFixed(1)),
      passRateDelta: parseFloat(passRateDelta.toFixed(1)),
      failureCountDelta,
      newFailureCount: newFailures.length,
      resolvedCount: resolvedFailures.length,
      regressionCount: regressions.length,
      verdict,
    },
  };
}
