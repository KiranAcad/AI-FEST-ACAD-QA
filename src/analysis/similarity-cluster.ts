/**
 * Similarity Clustering — Groups related failures by error pattern similarity.
 *
 * Uses Jaccard similarity on tokenized error messages + same-category matching
 * to automatically cluster failures that likely share the same root cause.
 * This helps engineers fix one issue and resolve many related tests.
 *
 * Algorithm:
 * 1. Tokenize each failure's error message into word-level n-grams
 * 2. Compute pairwise Jaccard similarity between all failure pairs
 * 3. Greedy clustering: assign each failure to the most similar existing cluster
 * 4. Generate descriptive labels and bulk action suggestions per cluster
 */

import { FailureAnalysis, RootCauseCategory } from '../types.js';

// ─── Types ──────────────────────────────────────────────────────────────────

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
  /** The longest common error substring shared by cluster members */
  sharedPattern: string;
  /** Suggested bulk action to resolve all failures in this cluster */
  suggestedBulkAction: string;
  /** Average confidence across cluster members */
  averageConfidence: string;
}

// ─── Tokenization ───────────────────────────────────────────────────────────

/**
 * Tokenize an error message into a set of meaningful words.
 * Strips noise like line numbers, file paths, and common Playwright boilerplate.
 */
function tokenize(text: string): Set<string> {
  const cleaned = text
    .toLowerCase()
    // Remove file paths
    .replace(/[a-z]:\\[^\s]+/gi, '')
    .replace(/\/[^\s]+\.[a-z]+/gi, '')
    // Remove line/column numbers
    .replace(/:\d+:\d+/g, '')
    .replace(/line \d+/gi, '')
    // Remove hex addresses and hashes
    .replace(/0x[0-9a-f]+/gi, '')
    // Remove URLs
    .replace(/https?:\/\/[^\s]+/gi, 'URL')
    // Remove timestamps
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/g, '')
    // Keep only alphanumeric words
    .replace(/[^a-z0-9\s]/g, ' ');

  const words = cleaned.split(/\s+/).filter(w => w.length > 2);

  // Also create bigrams for better matching
  const tokens = new Set<string>(words);
  for (let i = 0; i < words.length - 1; i++) {
    tokens.add(`${words[i]} ${words[i + 1]}`);
  }

  return tokens;
}

// ─── Similarity ─────────────────────────────────────────────────────────────

/**
 * Compute Jaccard similarity between two token sets.
 * Returns a value between 0.0 (completely different) and 1.0 (identical).
 */
function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1.0;
  if (a.size === 0 || b.size === 0) return 0.0;

  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection++;
  }

  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

// ─── Pattern Extraction ─────────────────────────────────────────────────────

/**
 * Find the longest common substring between two error messages.
 * Used to generate descriptive cluster labels.
 */
function findSharedPattern(messages: string[]): string {
  if (messages.length === 0) return '';
  if (messages.length === 1) return messages[0].slice(0, 100);

  // Find common words across all messages
  const wordSets = messages.map(m =>
    new Set(m.toLowerCase().split(/\s+/).filter(w => w.length > 3))
  );

  const commonWords: string[] = [];
  for (const word of wordSets[0]) {
    if (wordSets.every(ws => ws.has(word))) {
      commonWords.push(word);
    }
  }

  if (commonWords.length > 0) {
    // Find the longest contiguous shared substring
    const first = messages[0].toLowerCase();
    let bestMatch = '';

    for (const word of commonWords) {
      const idx = first.indexOf(word);
      if (idx >= 0) {
        // Expand around this word to find more shared context
        let start = idx;
        let end = idx + word.length;

        // Expand to include surrounding context
        while (start > 0 && first[start - 1] !== '\n') start--;
        while (end < first.length && first[end] !== '\n') end++;

        const candidate = first.slice(start, end).trim();
        // Verify this substring exists in all messages
        if (candidate.length > bestMatch.length &&
            messages.every(m => m.toLowerCase().includes(candidate.toLowerCase().slice(0, 40)))) {
          bestMatch = candidate;
        }
      }
    }

    if (bestMatch.length > 10) {
      return bestMatch.slice(0, 120);
    }
    return commonWords.slice(0, 8).join(' ');
  }

  return messages[0].slice(0, 80);
}

// ─── Bulk Action Generator ──────────────────────────────────────────────────

function generateBulkAction(cluster: { category: RootCauseCategory; sharedPattern: string; count: number }): string {
  const { category, sharedPattern, count } = cluster;

  switch (category) {
    case 'Locator/Selector Issue': {
      const selectorMatch = sharedPattern.match(/locator\(['"]([^'"]+)['"]\)/i) ||
                            sharedPattern.match(/'([#.][^']+)'/);
      const selector = selectorMatch ? selectorMatch[1] : 'the broken selector';
      return `Fix the locator '${selector}' to resolve all ${count} related failure(s). Use data-testid or role-based selectors for stability.`;
    }
    case 'Timing/Sync Issue':
      return `Increase timeouts or add explicit wait conditions (waitForResponse, waitForLoadState) to resolve all ${count} timeout failure(s).`;
    case 'Application Bug':
      return `File a bug report for the shared application defect affecting ${count} test(s). Pattern: "${sharedPattern.slice(0, 60)}"`;
    case 'Environment/Infra Issue':
      return `Check environment/service health. All ${count} failure(s) appear to stem from the same infrastructure issue.`;
    case 'Test Data Issue':
      return `Update test data (credentials, records) shared by ${count} test(s). The data may be stale or environment-specific.`;
    case 'Test Script Bug':
      return `Review and fix the test assertion logic affecting ${count} test(s). The test code has a shared bug pattern.`;
    default:
      return `Manually review the ${count} failure(s) sharing pattern: "${sharedPattern.slice(0, 60)}"`;
  }
}

// ─── Clustering Engine ──────────────────────────────────────────────────────

/**
 * Cluster failures by error message similarity and root cause category.
 *
 * @param analyses - Array of failure analyses to cluster
 * @param threshold - Similarity threshold (0.0 to 1.0). Default 0.35 for broad grouping.
 * @returns Array of failure clusters sorted by size (largest first)
 */
export function clusterFailures(
  analyses: FailureAnalysis[],
  threshold: number = 0.35
): FailureCluster[] {
  if (analyses.length === 0) return [];

  // Tokenize all error messages
  const tokenSets = analyses.map(a => tokenize(
    `${a.explanation} ${a.relevantLogExcerpt} ${a.suggestedAction}`
  ));

  // Greedy clustering
  const clusters: Array<{
    members: number[];
    category: RootCauseCategory;
    representativeTokens: Set<string>;
  }> = [];

  const assigned = new Set<number>();

  for (let i = 0; i < analyses.length; i++) {
    if (assigned.has(i)) continue;

    // Start a new cluster with this failure
    const cluster = {
      members: [i],
      category: analyses[i].category,
      representativeTokens: new Set(tokenSets[i]),
    };
    assigned.add(i);

    // Try to add remaining unassigned failures to this cluster
    for (let j = i + 1; j < analyses.length; j++) {
      if (assigned.has(j)) continue;

      // Must be same category
      if (analyses[j].category !== cluster.category) continue;

      // Check similarity against cluster representative
      const similarity = jaccardSimilarity(cluster.representativeTokens, tokenSets[j]);

      if (similarity >= threshold) {
        cluster.members.push(j);
        assigned.add(j);

        // Update representative tokens (intersection to keep only shared tokens)
        const intersection = new Set<string>();
        for (const t of cluster.representativeTokens) {
          if (tokenSets[j].has(t)) intersection.add(t);
        }
        if (intersection.size > 5) {
          cluster.representativeTokens = intersection;
        }
      }
    }

    clusters.push(cluster);
  }

  // Build FailureCluster objects
  const confidenceMap: Record<string, number> = { 'High': 3, 'Medium': 2, 'Low': 1 };
  const reverseConfidence: Record<number, string> = { 3: 'High', 2: 'Medium', 1: 'Low' };

  return clusters
    .map((c, idx) => {
      const failures = c.members.map(i => analyses[i]);
      const errorMessages = failures.map(f => f.relevantLogExcerpt || f.explanation);
      const sharedPattern = findSharedPattern(errorMessages);

      const avgConf = c.members.reduce((sum, i) =>
        sum + (confidenceMap[analyses[i].confidence] || 2), 0
      ) / c.members.length;
      const roundedConf = Math.round(avgConf);

      const cluster: FailureCluster = {
        clusterId: `cluster_${idx + 1}`,
        label: `${c.category} — ${failures.length} failure(s)`,
        category: c.category,
        count: failures.length,
        failures,
        sharedPattern,
        suggestedBulkAction: '',
        averageConfidence: reverseConfidence[roundedConf] || 'Medium',
      };

      cluster.suggestedBulkAction = generateBulkAction(cluster);

      return cluster;
    })
    .sort((a, b) => b.count - a.count); // Largest clusters first
}
