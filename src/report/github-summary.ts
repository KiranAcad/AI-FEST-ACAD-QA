/**
 * GitHub Actions Summary Generator — CI/CD Integration
 *
 * Generates a markdown string suitable for piping to $GITHUB_STEP_SUMMARY
 * in GitHub Actions workflows. Creates a rich, visual summary with:
 * - Executive metrics table
 * - Root cause distribution with emoji icons
 * - Top 5 failures with explanations
 * - Code fix availability indicators
 *
 * Usage in GitHub Actions:
 *   echo "$SUMMARY" >> $GITHUB_STEP_SUMMARY
 */

import { AnalysisReport, RootCauseCategory } from '../types.js';

// ─── Category Emoji Map ─────────────────────────────────────────────────────

const CATEGORY_EMOJI: Record<RootCauseCategory, string> = {
  'Locator/Selector Issue': '🎯',
  'Timing/Sync Issue': '⏳',
  'Test Data Issue': '📊',
  'Environment/Infra Issue': '🌐',
  'Application Bug': '🐛',
  'Test Script Bug': '📝',
  'Unknown/Needs Manual Review': '❓',
};

const CONFIDENCE_EMOJI: Record<string, string> = {
  'High': '🟢',
  'Medium': '🟡',
  'Low': '🔴',
};

/**
 * Generate a GitHub Actions step summary markdown string.
 *
 * @param report - The analysis report to summarize
 * @returns Markdown string for $GITHUB_STEP_SUMMARY
 */
export function generateGitHubSummary(report: AnalysisReport): string {
  const passRate = report.totalTests > 0
    ? ((report.totalTests - report.totalFailures) / report.totalTests * 100).toFixed(1)
    : '0.0';

  const totalPassed = report.totalTests - report.totalFailures;

  // Determine overall status
  let statusEmoji = '✅';
  let statusText = 'All Tests Passed';
  if (report.totalFailures > 0) {
    const failRate = parseFloat(passRate);
    if (failRate >= 80) {
      statusEmoji = '⚠️';
      statusText = 'Some Failures Detected';
    } else if (failRate >= 50) {
      statusEmoji = '🟠';
      statusText = 'Significant Failures';
    } else {
      statusEmoji = '🔴';
      statusText = 'Critical — Majority Failing';
    }
  }

  let md = '';

  // ─── Header ─────────────────────────────────────────────────────────
  md += `## ${statusEmoji} AI Failure Analysis Report\n\n`;
  md += `> **${statusText}** — ${report.totalFailures} of ${report.totalTests} tests failed\n`;
  md += `> 📅 ${new Date(report.timestamp).toLocaleString()}\n\n`;

  // ─── Executive Metrics Table ────────────────────────────────────────
  md += `### 📊 Executive Summary\n\n`;
  md += `| Metric | Value |\n`;
  md += `| :--- | :---: |\n`;
  md += `| **Total Tests** | ${report.totalTests} |\n`;
  md += `| **Passed** | ${totalPassed} ✅ |\n`;
  md += `| **Failed** | ${report.totalFailures} ❌ |\n`;
  md += `| **Pass Rate** | ${passRate}% |\n`;

  if (report.tokenUsage.inputTokens > 0) {
    md += `| **AI Tokens Used** | ${report.tokenUsage.inputTokens.toLocaleString()} in / ${report.tokenUsage.outputTokens.toLocaleString()} out |\n`;
    md += `| **Estimated Cost** | $${report.tokenUsage.estimatedCost.toFixed(4)} |\n`;
  } else {
    md += `| **AI Mode** | Offline / Local (Ollama) |\n`;
    md += `| **Cloud Cost** | $0.00 |\n`;
  }
  md += '\n';

  // ─── Root Cause Distribution ────────────────────────────────────────
  if (report.analyses.length > 0) {
    md += `### 🔍 Root Cause Distribution\n\n`;
    md += `| Category | Count | % | Emoji |\n`;
    md += `| :--- | :---: | :---: | :---: |\n`;

    const categoryCounts: Record<string, number> = {};
    for (const a of report.analyses) {
      categoryCounts[a.category] = (categoryCounts[a.category] || 0) + 1;
    }

    const sorted = Object.entries(categoryCounts).sort(([, a], [, b]) => b - a);
    for (const [category, count] of sorted) {
      const pct = ((count / report.totalFailures) * 100).toFixed(1);
      const emoji = CATEGORY_EMOJI[category as RootCauseCategory] || '❓';
      md += `| ${emoji} ${category} | ${count} | ${pct}% | ${emoji.repeat(Math.min(count, 5))} |\n`;
    }
    md += '\n';

    // ─── Top Failures ───────────────────────────────────────────────────
    const topN = Math.min(report.analyses.length, 10);
    md += `### 🚨 Top ${topN} Failure(s)\n\n`;

    for (let i = 0; i < topN; i++) {
      const a = report.analyses[i];
      const emoji = CATEGORY_EMOJI[a.category] || '❓';
      const confEmoji = CONFIDENCE_EMOJI[a.confidence] || '🟡';
      const hasFixBadge = a.codeFix ? ' 🔧' : '';

      md += `<details>\n`;
      md += `<summary>${emoji} <strong>${a.testName}</strong> — ${a.category} ${confEmoji}${hasFixBadge}</summary>\n\n`;
      md += `- **Category:** ${a.category}\n`;
      md += `- **Confidence:** ${a.confidence} ${confEmoji}\n`;
      md += `- **Explanation:** ${a.explanation}\n`;
      md += `- **Suggested Action:** ${a.suggestedAction}\n`;
      if (a.codeFix) {
        md += `- **Code Fix Available:** Yes — \`${a.codeFix.targetFile}\`\n`;
      }
      if (a.relevantLogExcerpt) {
        md += `\n\`\`\`\n${a.relevantLogExcerpt.slice(0, 300)}\n\`\`\`\n`;
      }
      md += `\n</details>\n\n`;
    }

    // ─── Code Fix Summary ─────────────────────────────────────────────
    const fixableCount = report.analyses.filter(a => a.codeFix).length;
    if (fixableCount > 0) {
      md += `### 🔧 Auto-Fix Available\n\n`;
      md += `**${fixableCount}** of ${report.totalFailures} failures have automated code fix patches available.\n`;
      md += `Run \`npm run analyze:fix\` to apply all fixes automatically.\n\n`;
    }
  }

  // ─── Footer ─────────────────────────────────────────────────────────
  md += `---\n`;
  md += `*Generated by [AI Failure Analysis Copilot](https://github.com/KiranAcad/AI-FEST-ACAD-QA) at ${report.timestamp}*\n`;

  return md;
}
