/**
 * Shared type definitions for the AI Failure Analysis Copilot.
 *
 * These types define the data contract between all modules:
 * parser → context builder → LLM analyzer → report generator
 */

// ─── Root Cause Taxonomy ────────────────────────────────────────────────────

/** Fixed set of root cause categories for failure classification. */
export type RootCauseCategory =
  | 'Locator/Selector Issue'
  | 'Timing/Sync Issue'
  | 'Test Data Issue'
  | 'Environment/Infra Issue'
  | 'Application Bug'
  | 'Test Script Bug'
  | 'Unknown/Needs Manual Review';

/** All valid root cause categories as an array, useful for validation. */
export const ROOT_CAUSE_CATEGORIES: RootCauseCategory[] = [
  'Locator/Selector Issue',
  'Timing/Sync Issue',
  'Test Data Issue',
  'Environment/Infra Issue',
  'Application Bug',
  'Test Script Bug',
  'Unknown/Needs Manual Review',
];

/** Confidence level for the LLM's classification. */
export type ConfidenceLevel = 'High' | 'Medium' | 'Low';

// ─── Parser Output ──────────────────────────────────────────────────────────

/** A single parsed failure extracted from test results. */
export interface ParsedFailure {
  /** Full test name (e.g., "Login > should submit valid credentials") */
  testName: string;
  /** Parent suite/describe block name */
  suiteName: string;
  /** Path to the test file */
  filePath: string;
  /** Primary error message */
  errorMessage: string;
  /** Full stack trace (may be trimmed downstream) */
  stackTrace: string;
  /** Last N log/stdout lines before failure */
  logLines: string[];
  /** Path to failure screenshot, if captured */
  screenshotPath?: string;
  /** Path to test video recording, if captured */
  videoPath?: string;
  /** Test execution duration in milliseconds */
  duration: number;
  /** Number of retry attempts */
  retries: number;
  /** Extracted failing line context (file path + line number) */
  errorLocation?: {
    file: string;
    line: number;
    column?: number;
    snippet?: string;
  };
}

// ─── Code Diff / Auto-Fix ───────────────────────────────────────────────────

export interface CodeFixSuggestion {
  targetFile: string;
  startLine: number;
  endLine: number;
  originalCode: string;
  replacementCode: string;
  unifiedDiff: string;
  explanation: string;
}

// ─── LLM Analysis Output ────────────────────────────────────────────────────

/** LLM analysis result for a single failed test. */
export interface FailureAnalysis {
  /** Test name (echoed back for correlation) */
  testName: string;
  /** Classified root cause category */
  category: RootCauseCategory;
  /** Confidence in the classification */
  confidence: ConfidenceLevel;
  /** Human-readable explanation of why this category was chosen */
  explanation: string;
  /** Suggested next action for the QA engineer */
  suggestedAction: string;
  /** Most relevant excerpt from the logs/stack trace */
  relevantLogExcerpt: string;
  /** Suggested automated code fix patch, if applicable */
  codeFix?: CodeFixSuggestion;
  /** Visual screenshot diagnosis, if visual analysis was performed */
  visualAnalysis?: string;
}

// ─── Failure Clustering ─────────────────────────────────────────────────────

/** A cluster of related failures sharing similar error patterns. */
export interface FailureCluster {
  /** Unique cluster identifier */
  clusterId: string;
  /** Human-readable label describing the shared pattern */
  label: string;
  /** The root cause category shared by cluster members */
  category: RootCauseCategory;
  /** Number of failures in this cluster */
  count: number;
  /** The grouped failure analyses */
  failures: FailureAnalysis[];
  /** The common error substring shared by cluster members */
  sharedPattern: string;
  /** Suggested bulk action to resolve all failures in this cluster */
  suggestedBulkAction: string;
  /** Average confidence across cluster members */
  averageConfidence: string;
}

// ─── Flaky Test Metrics ─────────────────────────────────────────────────────

export interface FlakyTestMetric {
  testName: string;
  totalRuns: number;
  totalFailures: number;
  flakinessScore: number; // 0.0 (stable) to 1.0 (highly flaky)
  lastStatus: 'PASSED' | 'FAILED';
  lastFailureCategory?: RootCauseCategory;
  lastRunTimestamp: string;
}

// ─── Report ─────────────────────────────────────────────────────────────────

/** Token usage tracking for cost estimation. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  estimatedCost: number;
}

/** Complete analysis report for a batch of failures. */
export interface AnalysisReport {
  /** Unique run identifier for history tracking */
  runId?: string;
  /** ISO timestamp of when the analysis was run */
  timestamp: string;
  /** Path to the input file/directory that was analyzed */
  inputPath: string;
  /** Total number of tests in the run (passed + failed) */
  totalTests: number;
  /** Number of failed tests that were analyzed */
  totalFailures: number;
  /** Per-failure analysis results */
  analyses: FailureAnalysis[];
  /** Failure similarity clusters (auto-grouped related failures) */
  clusters?: FailureCluster[];
  /** Flaky test history insights */
  flakyMetrics?: FlakyTestMetric[];
  /** Aggregate token usage and cost */
  tokenUsage: TokenUsage;
}

// ─── Trend Analytics ────────────────────────────────────────────────────────

/** Pass rate data point for trend analytics. */
export interface PassRateTrend {
  runId: string;
  timestamp: string;
  totalTests: number;
  totalFailures: number;
  passRate: number;
}

/** Top failing test entry. */
export interface TopFailingTest {
  testName: string;
  failureCount: number;
  lastCategory: string;
  lastTimestamp: string;
}

/** Category trend data point. */
export interface CategoryTrend {
  runId: string;
  timestamp: string;
  categories: Record<string, number>;
}

// ─── LLM Provider ───────────────────────────────────────────────────────────

export type LLMProvider = 'anthropic' | 'ollama';

// ─── CLI Options ────────────────────────────────────────────────────────────

/** Report output format options. */
export type ReportFormat = 'md' | 'html' | 'both' | 'junit' | 'github-summary' | 'all';

/** CLI command options. */
export interface AnalyzeOptions {
  input: string;
  output: string;
  format: ReportFormat;
  model?: string;
  provider?: LLMProvider;
  ollamaUrl?: string;
  suggestFix?: boolean;
  applyFix?: boolean;
  vision?: boolean;
  allureDir?: string;
  concurrency?: number;
}

