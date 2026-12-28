import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import {
  AnalysisReport,
  CategoryTrend,
  FailureAnalysis,
  FlakyTestMetric,
  ParsedFailure,
  PassRateTrend,
  TopFailingTest,
} from '../types.js';

let dbInstance: Database.Database | null = null;

function getDb(): Database.Database {
  if (dbInstance) return dbInstance;

  const dataDir = path.resolve(process.cwd(), 'data');
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  const dbPath = path.join(dataDir, 'failure_history.db');
  dbInstance = new Database(dbPath);

  // Initialize schema
  dbInstance.exec(`
    CREATE TABLE IF NOT EXISTS test_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      test_name TEXT NOT NULL,
      status TEXT NOT NULL,
      failure_category TEXT,
      duration INTEGER,
      timestamp TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_test_name ON test_runs(test_name);

    CREATE TABLE IF NOT EXISTS analysis_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL UNIQUE,
      timestamp TEXT NOT NULL,
      total_tests INTEGER NOT NULL,
      total_failures INTEGER NOT NULL,
      report_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_analysis_run_id ON analysis_runs(run_id);
    CREATE INDEX IF NOT EXISTS idx_analysis_timestamp ON analysis_runs(timestamp);
  `);

  return dbInstance;
}

// ─── Individual Test Result Recording ───────────────────────────────────────

export function recordTestResult(
  failure: ParsedFailure,
  analysis?: FailureAnalysis,
  timestamp: string = new Date().toISOString()
): void {
  try {
    const db = getDb();
    const stmt = db.prepare(`
      INSERT INTO test_runs (test_name, status, failure_category, duration, timestamp)
      VALUES (?, ?, ?, ?, ?)
    `);
    stmt.run(
      failure.testName,
      'FAILED',
      analysis?.category || 'Unknown',
      failure.duration,
      timestamp
    );
  } catch (err) {
    console.warn('Failed to record test result in SQLite history DB:', err);
  }
}

export function getFlakyTestMetrics(): FlakyTestMetric[] {
  try {
    const db = getDb();
    const stmt = db.prepare(`
      SELECT 
        test_name,
        COUNT(*) as total_runs,
        SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) as total_failures,
        MAX(timestamp) as last_timestamp
      FROM test_runs
      GROUP BY test_name
      HAVING total_runs > 0
      ORDER BY total_failures DESC
    `);

    const rows = stmt.all() as Array<{
      test_name: string;
      total_runs: number;
      total_failures: number;
      last_timestamp: string;
    }>;

    return rows.map(r => {
      const flakinessScore = Math.min(1.0, r.total_failures / Math.max(1, r.total_runs));
      return {
        testName: r.test_name,
        totalRuns: r.total_runs,
        totalFailures: r.total_failures,
        flakinessScore: parseFloat(flakinessScore.toFixed(2)),
        lastStatus: 'FAILED',
        lastRunTimestamp: r.last_timestamp,
      };
    });
  } catch (err) {
    console.warn('Failed to retrieve flaky metrics from SQLite DB:', err);
    return [];
  }
}

// ─── Analysis Run History ───────────────────────────────────────────────────

/**
 * Generate a unique run ID for an analysis run.
 */
export function generateRunId(): string {
  const now = new Date();
  const dateStr = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const rand = Math.random().toString(36).substring(2, 7);
  return `run_${dateStr}_${rand}`;
}

/**
 * Record a completed analysis run in the database.
 */
export function recordAnalysisRun(report: AnalysisReport): string {
  try {
    const db = getDb();
    const runId = report.runId || generateRunId();

    const stmt = db.prepare(`
      INSERT OR REPLACE INTO analysis_runs (run_id, timestamp, total_tests, total_failures, report_json)
      VALUES (?, ?, ?, ?, ?)
    `);

    // Store a clean copy without the potentially large clusters for DB storage
    const reportCopy = { ...report, runId };
    const reportJson = JSON.stringify(reportCopy);

    stmt.run(
      runId,
      report.timestamp,
      report.totalTests,
      report.totalFailures,
      reportJson
    );

    return runId;
  } catch (err) {
    console.warn('Failed to record analysis run:', err);
    return report.runId || 'unknown';
  }
}

/**
 * Get a list of all past analysis runs (metadata only, no full report).
 */
export function getAnalysisRuns(limit: number = 50): Array<{
  runId: string;
  timestamp: string;
  totalTests: number;
  totalFailures: number;
  passRate: number;
}> {
  try {
    const db = getDb();
    const stmt = db.prepare(`
      SELECT run_id, timestamp, total_tests, total_failures
      FROM analysis_runs
      ORDER BY timestamp DESC
      LIMIT ?
    `);

    const rows = stmt.all(limit) as Array<{
      run_id: string;
      timestamp: string;
      total_tests: number;
      total_failures: number;
    }>;

    return rows.map(r => ({
      runId: r.run_id,
      timestamp: r.timestamp,
      totalTests: r.total_tests,
      totalFailures: r.total_failures,
      passRate: r.total_tests > 0
        ? parseFloat(((1 - r.total_failures / r.total_tests) * 100).toFixed(1))
        : 0,
    }));
  } catch (err) {
    console.warn('Failed to retrieve analysis runs:', err);
    return [];
  }
}

/**
 * Get the full report for a specific analysis run.
 */
export function getRunById(runId: string): AnalysisReport | null {
  try {
    const db = getDb();
    const stmt = db.prepare(`
      SELECT report_json FROM analysis_runs WHERE run_id = ?
    `);
    const row = stmt.get(runId) as { report_json: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.report_json) as AnalysisReport;
  } catch (err) {
    console.warn(`Failed to retrieve analysis run ${runId}:`, err);
    return null;
  }
}

// ─── Trend Analytics ────────────────────────────────────────────────────────

/**
 * Get pass rate trend over the last N analysis runs.
 */
export function getPassRateTrend(limit: number = 20): PassRateTrend[] {
  try {
    const db = getDb();
    const stmt = db.prepare(`
      SELECT run_id, timestamp, total_tests, total_failures
      FROM analysis_runs
      ORDER BY timestamp DESC
      LIMIT ?
    `);

    const rows = stmt.all(limit) as Array<{
      run_id: string;
      timestamp: string;
      total_tests: number;
      total_failures: number;
    }>;

    return rows.reverse().map(r => ({
      runId: r.run_id,
      timestamp: r.timestamp,
      totalTests: r.total_tests,
      totalFailures: r.total_failures,
      passRate: r.total_tests > 0
        ? parseFloat(((1 - r.total_failures / r.total_tests) * 100).toFixed(1))
        : 0,
    }));
  } catch (err) {
    console.warn('Failed to retrieve pass rate trend:', err);
    return [];
  }
}

/**
 * Get the top N most frequently failing test names across all runs.
 */
export function getTopFailingTests(limit: number = 10): TopFailingTest[] {
  try {
    const db = getDb();
    const stmt = db.prepare(`
      SELECT
        test_name,
        COUNT(*) as failure_count,
        failure_category as last_category,
        MAX(timestamp) as last_timestamp
      FROM test_runs
      WHERE status = 'FAILED'
      GROUP BY test_name
      ORDER BY failure_count DESC
      LIMIT ?
    `);

    const rows = stmt.all(limit) as Array<{
      test_name: string;
      failure_count: number;
      last_category: string;
      last_timestamp: string;
    }>;

    return rows.map(r => ({
      testName: r.test_name,
      failureCount: r.failure_count,
      lastCategory: r.last_category,
      lastTimestamp: r.last_timestamp,
    }));
  } catch (err) {
    console.warn('Failed to retrieve top failing tests:', err);
    return [];
  }
}

/**
 * Get category distribution trend over the last N runs.
 */
export function getCategoryTrend(limit: number = 20): CategoryTrend[] {
  try {
    const db = getDb();
    const stmt = db.prepare(`
      SELECT run_id, timestamp, report_json
      FROM analysis_runs
      ORDER BY timestamp DESC
      LIMIT ?
    `);

    const rows = stmt.all(limit) as Array<{
      run_id: string;
      timestamp: string;
      report_json: string;
    }>;

    return rows.reverse().map(r => {
      const report = JSON.parse(r.report_json) as AnalysisReport;
      const categories: Record<string, number> = {};
      for (const a of report.analyses) {
        categories[a.category] = (categories[a.category] || 0) + 1;
      }
      return {
        runId: r.run_id,
        timestamp: r.timestamp,
        categories,
      };
    });
  } catch (err) {
    console.warn('Failed to retrieve category trend:', err);
    return [];
  }
}
