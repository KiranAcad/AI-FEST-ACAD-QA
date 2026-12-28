/**
 * JUnit XML Report Generator — CI/CD Integration
 *
 * Generates standard JUnit XML format from AI analysis results.
 * Compatible with GitHub Actions, Jenkins, Azure DevOps, CircleCI, and
 * any CI/CD system that supports JUnit XML test reports.
 *
 * The AI triage category, confidence, and explanation are injected into
 * the failure message so they appear directly in CI dashboards.
 */

import { AnalysisReport, FailureAnalysis } from '../types.js';

/**
 * Escape special XML characters to prevent malformed output.
 */
function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    // Remove control characters that are invalid in XML
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
}

/**
 * Extract suite name from a test name like "Suite > Subsuite > Test Name"
 */
function extractSuiteName(testName: string): string {
  const parts = testName.split(' > ');
  if (parts.length > 1) {
    return parts.slice(0, -1).join(' > ');
  }
  return 'Default Suite';
}

/**
 * Extract just the test case name (last part after ' > ')
 */
function extractTestCaseName(testName: string): string {
  const parts = testName.split(' > ');
  return parts[parts.length - 1].trim();
}

/**
 * Generate standard JUnit XML from an AnalysisReport.
 *
 * @param report - The analysis report to convert
 * @returns Valid JUnit XML string
 */
export function generateJUnitXML(report: AnalysisReport): string {
  const timestamp = report.timestamp;
  const totalTests = report.totalTests;
  const totalFailures = report.totalFailures;
  const totalPassed = totalTests - totalFailures;

  // Group analyses by suite
  const suites = new Map<string, FailureAnalysis[]>();
  for (const analysis of report.analyses) {
    const suiteName = extractSuiteName(analysis.testName);
    if (!suites.has(suiteName)) {
      suites.set(suiteName, []);
    }
    suites.get(suiteName)!.push(analysis);
  }

  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += `<testsuites name="AI Failure Analysis" tests="${totalTests}" failures="${totalFailures}" errors="0" time="0" timestamp="${escapeXml(timestamp)}">\n`;

  // Create a passing suite entry for tests that passed
  if (totalPassed > 0) {
    xml += `  <testsuite name="Passing Tests" tests="${totalPassed}" failures="0" errors="0" skipped="0" time="0">\n`;
    xml += `    <!-- ${totalPassed} test(s) passed — not individually listed -->\n`;
    xml += `  </testsuite>\n`;
  }

  // Create test suite entries for each failure group
  for (const [suiteName, analyses] of suites) {
    xml += `  <testsuite name="${escapeXml(suiteName)}" tests="${analyses.length}" failures="${analyses.length}" errors="0" skipped="0" time="0" timestamp="${escapeXml(timestamp)}">\n`;

    for (const analysis of analyses) {
      const testCaseName = extractTestCaseName(analysis.testName);

      xml += `    <testcase name="${escapeXml(testCaseName)}" classname="${escapeXml(suiteName)}" time="0">\n`;

      // Build failure message with AI triage info
      const failureMessage = `[AI Triage: ${analysis.category}] (${analysis.confidence} confidence) ${analysis.explanation}`;
      const failureDetail = [
        `Category: ${analysis.category}`,
        `Confidence: ${analysis.confidence}`,
        `Explanation: ${analysis.explanation}`,
        `Suggested Action: ${analysis.suggestedAction}`,
        `---`,
        `Relevant Log Excerpt:`,
        analysis.relevantLogExcerpt,
      ].join('\n');

      xml += `      <failure message="${escapeXml(failureMessage)}" type="${escapeXml(analysis.category)}">\n`;
      xml += escapeXml(failureDetail);
      xml += '\n';
      xml += `      </failure>\n`;

      // Add AI properties
      xml += `      <properties>\n`;
      xml += `        <property name="ai.category" value="${escapeXml(analysis.category)}" />\n`;
      xml += `        <property name="ai.confidence" value="${escapeXml(analysis.confidence)}" />\n`;
      xml += `        <property name="ai.suggestedAction" value="${escapeXml(analysis.suggestedAction)}" />\n`;
      if (analysis.codeFix) {
        xml += `        <property name="ai.hasCodeFix" value="true" />\n`;
        xml += `        <property name="ai.codeFixFile" value="${escapeXml(analysis.codeFix.targetFile)}" />\n`;
      }
      if (analysis.visualAnalysis) {
        xml += `        <property name="ai.hasVisualAnalysis" value="true" />\n`;
      }
      xml += `      </properties>\n`;

      xml += `    </testcase>\n`;
    }

    xml += `  </testsuite>\n`;
  }

  xml += `</testsuites>\n`;

  return xml;
}
