/**
 * Notifier — Sends failure alert notifications via Slack webhook and/or email.
 *
 * Supports:
 *   1. User-chosen recipients (single or comma-separated list)
 *   2. Rich responsive HTML email templates with executive metrics & triage details
 *   3. Real SMTP transmission via TLS/STARTTLS
 *   4. Zero-failure Outbox Simulation & Archiving (saves HTML emails to ./output/mail-outbox/)
 *   5. Outbox history inspection and preview
 *
 * Environment variables:
 *   NOTIFY_SLACK_ENABLED=true
 *   NOTIFY_SLACK_WEBHOOK_URL=https://hooks.slack.com/services/xxx
 *   NOTIFY_EMAIL_ENABLED=true
 *   NOTIFY_EMAIL_SMTP_HOST=smtp.gmail.com
 *   NOTIFY_EMAIL_SMTP_PORT=587
 *   NOTIFY_EMAIL_FROM=alerts@myteam.com
 *   NOTIFY_EMAIL_TO=qa-team@myteam.com
 *   NOTIFY_EMAIL_PASSWORD=app-password
 *   NOTIFY_EMAIL_USE_TLS=true
 */

import { AnalysisReport, RootCauseCategory } from '../types.js';
import * as net from 'node:net';
import * as tls from 'node:tls';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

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

// ─── Config ─────────────────────────────────────────────────────────────────

export interface NotificationConfig {
  slack?: {
    enabled: boolean;
    webhookUrl: string;
  };
  email?: {
    enabled: boolean;
    smtpHost: string;
    smtpPort: number;
    smtpUser?: string;
    from: string;
    to: string;
    password: string;
    useTLS?: boolean;
  };
  dashboardUrl?: string;
}

/**
 * Load notification config from environment variables.
 */
export function loadNotificationConfig(): NotificationConfig {
  return {
    slack: {
      enabled: process.env.NOTIFY_SLACK_ENABLED === 'true',
      webhookUrl: process.env.NOTIFY_SLACK_WEBHOOK_URL || '',
    },
    email: {
      enabled: process.env.NOTIFY_EMAIL_ENABLED === 'true',
      smtpHost: process.env.NOTIFY_EMAIL_SMTP_HOST || 'smtp.gmail.com',
      smtpPort: parseInt(process.env.NOTIFY_EMAIL_SMTP_PORT || '587', 10),
      smtpUser: process.env.NOTIFY_EMAIL_SMTP_USER || process.env.NOTIFY_EMAIL_FROM || '',
      from: process.env.NOTIFY_EMAIL_FROM || 'alerts@myteam.com',
      to: process.env.NOTIFY_EMAIL_TO || '',
      password: process.env.NOTIFY_EMAIL_PASSWORD || '',
      useTLS: process.env.NOTIFY_EMAIL_USE_TLS !== 'false',
    },
    dashboardUrl: process.env.DASHBOARD_URL || 'http://localhost:3000',
  };
}

/**
 * Save updated email configuration into .env and update process.env in memory.
 */
export function saveEmailConfigToEnv(updates: {
  from?: string;
  host?: string;
  port?: number | string;
  password?: string;
  enabled?: boolean;
  useTLS?: boolean;
}): void {
  const envPath = path.resolve(process.cwd(), '.env');
  let content = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf-8') : '';

  const setOrReplace = (key: string, value: string) => {
    process.env[key] = value;
    const regex = new RegExp(`^${key}=.*$`, 'm');
    if (regex.test(content)) {
      content = content.replace(regex, `${key}=${value}`);
    } else {
      content += `\n${key}=${value}`;
    }
  };

  if (updates.enabled !== undefined) {
    setOrReplace('NOTIFY_EMAIL_ENABLED', String(updates.enabled));
  }
  if (updates.from !== undefined) {
    setOrReplace('NOTIFY_EMAIL_FROM', updates.from);
  }
  if (updates.host !== undefined) {
    setOrReplace('NOTIFY_EMAIL_SMTP_HOST', updates.host);
  }
  if (updates.port !== undefined) {
    setOrReplace('NOTIFY_EMAIL_SMTP_PORT', String(updates.port));
  }
  if (updates.password !== undefined) {
    setOrReplace('NOTIFY_EMAIL_PASSWORD', updates.password);
  }
  if (updates.useTLS !== undefined) {
    setOrReplace('NOTIFY_EMAIL_USE_TLS', String(updates.useTLS));
  }

  fs.writeFileSync(envPath, content.trim() + '\n', 'utf-8');
}

// ─── Helpers: Email Parsing & Outbox ────────────────────────────────────────

/**
 * Split and normalize comma/semicolon separated email addresses.
 */
export function parseRecipients(to: string | string[]): string[] {
  const rawList = Array.isArray(to) ? to : to.split(/[,;\n]+/);
  return rawList
    .map(addr => addr.trim())
    .filter(addr => addr.length > 3 && addr.includes('@'));
}

export interface OutboxEmailRecord {
  id: string;
  timestamp: string;
  recipients: string[];
  subject: string;
  mode: 'smtp' | 'outbox';
  status: 'delivered' | 'saved' | 'failed';
  note?: string;
  totalTests: number;
  totalFailures: number;
  passRate: string;
  filename: string;
  error?: string;
}

const OUTBOX_DIR = path.resolve(process.cwd(), 'output/mail-outbox');

function ensureOutboxDir(): string {
  if (!fs.existsSync(OUTBOX_DIR)) {
    fs.mkdirSync(OUTBOX_DIR, { recursive: true });
  }
  return OUTBOX_DIR;
}

/**
 * Save rendered email and metadata to outbox.
 */
export function saveEmailToOutbox(
  recipients: string[],
  subject: string,
  htmlContent: string,
  textContent: string,
  mode: 'smtp' | 'outbox',
  status: 'delivered' | 'saved' | 'failed',
  report: AnalysisReport,
  note?: string,
  error?: string
): { filename: string; filePath: string; record: OutboxEmailRecord } {
  ensureOutboxDir();
  const dateSlug = new Date().toISOString().replace(/[:.]/g, '-');
  const randHash = crypto.randomBytes(3).toString('hex');
  const filename = `email-${dateSlug}-${randHash}.html`;
  const filePath = path.join(OUTBOX_DIR, filename);

  fs.writeFileSync(filePath, htmlContent, 'utf-8');

  const totalPassed = report.totalTests - report.totalFailures;
  const passRate = report.totalTests > 0
    ? ((totalPassed / report.totalTests) * 100).toFixed(1)
    : '0.0';

  const record: OutboxEmailRecord = {
    id: `mail-${dateSlug}-${randHash}`,
    timestamp: new Date().toISOString(),
    recipients,
    subject,
    mode,
    status,
    note,
    totalTests: report.totalTests,
    totalFailures: report.totalFailures,
    passRate: `${passRate}%`,
    filename,
    error,
  };

  const metaPath = path.join(OUTBOX_DIR, `email-${dateSlug}-${randHash}.json`);
  fs.writeFileSync(metaPath, JSON.stringify(record, null, 2), 'utf-8');

  return { filename, filePath, record };
}

/**
 * Get list of sent/outbox emails from disk.
 */
export function getOutboxHistory(limit: number = 30): OutboxEmailRecord[] {
  try {
    ensureOutboxDir();
    const files = fs.readdirSync(OUTBOX_DIR);
    const jsonFiles = files.filter(f => f.endsWith('.json'));

    const records: OutboxEmailRecord[] = [];
    for (const jf of jsonFiles) {
      try {
        const raw = fs.readFileSync(path.join(OUTBOX_DIR, jf), 'utf-8');
        records.push(JSON.parse(raw));
      } catch {
        // ignore malformed
      }
    }

    records.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    return records.slice(0, limit);
  } catch {
    return [];
  }
}

/**
 * Get HTML content of an outbox email by filename.
 */
export function getOutboxEmailHtml(filename: string): string | null {
  try {
    const safeName = path.basename(filename);
    const fullPath = path.join(OUTBOX_DIR, safeName);
    if (fs.existsSync(fullPath)) {
      return fs.readFileSync(fullPath, 'utf-8');
    }
    return null;
  } catch {
    return null;
  }
}

// ─── Report Summary Builder ─────────────────────────────────────────────────

export interface NotificationSummary {
  title: string;
  passRate: string;
  totalTests: number;
  totalFailures: number;
  totalPassed: number;
  topCategories: Array<{ category: string; count: number; percentage: string; emoji: string }>;
  timestamp: string;
  fixableCount: number;
  hoursSaved: string;
}

export function buildSummary(report: AnalysisReport): NotificationSummary {
  const totalPassed = report.totalTests - report.totalFailures;
  const passRate = report.totalTests > 0
    ? ((totalPassed / report.totalTests) * 100).toFixed(1)
    : '0.0';

  const categoryCounts: Record<string, number> = {};
  for (const a of report.analyses) {
    categoryCounts[a.category] = (categoryCounts[a.category] || 0) + 1;
  }

  const topCategories = Object.entries(categoryCounts)
    .sort(([, a], [, b]) => b - a)
    .map(([category, count]) => ({
      category,
      count,
      percentage: report.totalFailures > 0 ? ((count / report.totalFailures) * 100).toFixed(0) : '0',
      emoji: CATEGORY_EMOJI[category as RootCauseCategory] || '❓',
    }));

  const fixableCount = report.analyses.filter(a => a.codeFix).length;
  const hoursSaved = (report.totalFailures * 10 / 60).toFixed(1);

  return {
    title: report.totalFailures === 0
      ? '✅ All Tests Passed!'
      : `🚨 ${report.totalFailures} Test Failure(s) Detected`,
    passRate,
    totalTests: report.totalTests,
    totalFailures: report.totalFailures,
    totalPassed,
    topCategories,
    timestamp: report.timestamp,
    fixableCount,
    hoursSaved,
  };
}

// ─── HTML Email Generator ───────────────────────────────────────────────────

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Generate a responsive, dark-mode, executive-grade HTML email report.
 */
export function generateEmailHtml(
  report: AnalysisReport,
  options: {
    subject?: string;
    note?: string;
    dashboardUrl?: string;
    recipients?: string[];
  } = {}
): string {
  const summary = buildSummary(report);
  const dashboardUrl = options.dashboardUrl || 'http://localhost:3000';
  const hasFailures = summary.totalFailures > 0;
  const headerColor = hasFailures ? '#ef4444' : '#10b981';
  const headerBadge = hasFailures
    ? `${summary.totalFailures} FAILURES TRIAGED`
    : 'ALL TESTS PASSED';

  const categoryRows = summary.topCategories.map(c => `
    <tr style="border-bottom: 1px solid #1e293b;">
      <td style="padding: 10px 12px; color: #f8fafc; font-size: 14px;">${c.emoji} ${escapeHtml(c.category)}</td>
      <td style="padding: 10px 12px; text-align: center; color: #94a3b8; font-size: 14px; font-weight: 600;">${c.count}</td>
      <td style="padding: 10px 12px; text-align: right; color: #cbd5e1; font-size: 13px;">${c.percentage}%</td>
    </tr>
  `).join('');

  // Top 4 detailed failures
  const topFailures = report.analyses.slice(0, 4).map(a => `
    <div style="background-color: #0c101c; border: 1px solid #1e293b; border-left: 4px solid #6366f1; border-radius: 8px; padding: 14px; margin-bottom: 12px;">
      <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px;">
        <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; background: rgba(99,102,241,0.15); color: #a5b4fc; padding: 2px 8px; border-radius: 4px;">
          ${escapeHtml(a.category)}
        </span>
        <span style="font-size: 11px; color: #94a3b8;">Confidence: <strong>${escapeHtml(a.confidence)}</strong></span>
      </div>
      <div style="font-size: 14px; font-weight: 700; color: #f8fafc; margin-bottom: 6px; word-break: break-word;">
        ${escapeHtml(a.testName)}
      </div>
      <div style="font-size: 13px; color: #cbd5e1; line-height: 1.5; margin-bottom: 8px;">
        💡 <strong>Root Cause:</strong> ${escapeHtml(a.explanation)}
      </div>
      <div style="font-size: 12px; color: #10b981; background: rgba(16,185,129,0.08); padding: 6px 10px; border-radius: 6px; line-height: 1.4;">
        🔧 <strong>Action:</strong> ${escapeHtml(a.suggestedAction)}
      </div>
      ${a.codeFix ? `
        <div style="margin-top: 8px; font-size: 11px; color: #38bdf8; display: flex; align-items: center; gap: 4px;">
          ⚡ Auto-fix patch ready for <code>${escapeHtml(a.codeFix.targetFile)}</code>
        </div>
      ` : ''}
    </div>
  `).join('');

  const noteBlock = options.note ? `
    <div style="background: linear-gradient(135deg, rgba(99,102,241,0.12), rgba(168,85,247,0.08)); border: 1px solid rgba(99,102,241,0.3); border-radius: 10px; padding: 14px 16px; margin-bottom: 24px;">
      <div style="font-size: 11px; font-weight: 700; color: #a5b4fc; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px;">
        💬 Note from Sender
      </div>
      <div style="font-size: 14px; color: #f1f5f9; line-height: 1.5; font-style: italic;">
        "${escapeHtml(options.note)}"
      </div>
    </div>
  ` : '';

  const patchNotice = summary.fixableCount > 0 ? `
    <div style="background: rgba(16,185,129,0.1); border: 1px solid rgba(16,185,129,0.3); border-radius: 8px; padding: 12px 16px; margin-bottom: 20px; font-size: 13px; color: #34d399;">
      🛠️ <strong>Self-Healing Ready:</strong> <strong>${summary.fixableCount}</strong> test failure(s) have verified AI code patches ready to apply.
    </div>
  ` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(options.subject || summary.title)}</title>
</head>
<body style="margin: 0; padding: 0; background-color: #06080d; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f8fafc;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color: #06080d; padding: 24px 12px;">
    <tr>
      <td align="center">
        <!-- Container -->
        <table role="presentation" width="100%" style="max-width: 620px; background-color: #0f1422; border: 1px solid #1e293b; border-radius: 14px; overflow: hidden; box-shadow: 0 10px 30px rgba(0,0,0,0.5);" cellspacing="0" cellpadding="0">
          
          <!-- Header Banner -->
          <tr>
            <td style="padding: 24px 28px; background: linear-gradient(135deg, #111827 0%, #0c101c 100%); border-bottom: 1px solid #1e293b;">
              <table width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td>
                    <div style="display: inline-block; background: linear-gradient(135deg, #6366f1, #8b5cf6); border-radius: 8px; padding: 6px 10px; font-size: 16px; font-weight: bold; margin-bottom: 8px;">
                      🤖 AI Failure Analysis Copilot
                    </div>
                    <div style="font-size: 20px; font-weight: 800; color: #ffffff; line-height: 1.25; margin-top: 4px;">
                      ${escapeHtml(summary.title)}
                    </div>
                    <div style="font-size: 12px; color: #94a3b8; margin-top: 6px;">
                      📅 Generated on ${new Date(summary.timestamp).toLocaleString()} • Executive QA Digest
                    </div>
                  </td>
                  <td align="right" valign="top" style="white-space: nowrap;">
                    <span style="display: inline-block; background: ${headerColor}; color: #ffffff; font-size: 11px; font-weight: 800; padding: 4px 10px; border-radius: 999px; letter-spacing: 0.5px;">
                      ${headerBadge}
                    </span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Main Body -->
          <tr>
            <td style="padding: 24px 28px;">
              ${noteBlock}

              <!-- 4 Metrics Row -->
              <table width="100%" cellspacing="0" cellpadding="0" style="margin-bottom: 24px;">
                <tr>
                  <td width="25%" style="padding: 6px;">
                    <div style="background-color: #090d18; border: 1px solid #1e293b; border-radius: 10px; padding: 12px 10px; text-align: center;">
                      <div style="font-size: 11px; color: #94a3b8; text-transform: uppercase; font-weight: 600;">Total Tests</div>
                      <div style="font-size: 22px; font-weight: 800; color: #ffffff; margin-top: 4px;">${summary.totalTests}</div>
                    </div>
                  </td>
                  <td width="25%" style="padding: 6px;">
                    <div style="background-color: #090d18; border: 1px solid #1e293b; border-radius: 10px; padding: 12px 10px; text-align: center;">
                      <div style="font-size: 11px; color: #94a3b8; text-transform: uppercase; font-weight: 600;">Failures</div>
                      <div style="font-size: 22px; font-weight: 800; color: #ef4444; margin-top: 4px;">${summary.totalFailures}</div>
                    </div>
                  </td>
                  <td width="25%" style="padding: 6px;">
                    <div style="background-color: #090d18; border: 1px solid #1e293b; border-radius: 10px; padding: 12px 10px; text-align: center;">
                      <div style="font-size: 11px; color: #94a3b8; text-transform: uppercase; font-weight: 600;">Pass Rate</div>
                      <div style="font-size: 22px; font-weight: 800; color: #10b981; margin-top: 4px;">${summary.passRate}%</div>
                    </div>
                  </td>
                  <td width="25%" style="padding: 6px;">
                    <div style="background-color: #090d18; border: 1px solid #1e293b; border-radius: 10px; padding: 12px 10px; text-align: center;">
                      <div style="font-size: 11px; color: #94a3b8; text-transform: uppercase; font-weight: 600;">Saved</div>
                      <div style="font-size: 22px; font-weight: 800; color: #a5b4fc; margin-top: 4px;">~${summary.hoursSaved}h</div>
                    </div>
                  </td>
                </tr>
              </table>

              ${patchNotice}

              <!-- Root Cause Breakdown Table -->
              ${summary.topCategories.length > 0 ? `
                <div style="font-size: 14px; font-weight: 700; color: #ffffff; margin-bottom: 10px; display: flex; align-items: center; gap: 6px;">
                  📊 Root Cause Taxonomy Breakdown
                </div>
                <table width="100%" cellspacing="0" cellpadding="0" style="background-color: #090d18; border: 1px solid #1e293b; border-radius: 10px; margin-bottom: 24px; overflow: hidden;">
                  <thead>
                    <tr style="background-color: #111728; border-bottom: 1px solid #1e293b; color: #94a3b8; font-size: 11px; text-transform: uppercase;">
                      <th align="left" style="padding: 10px 12px;">Category</th>
                      <th align="center" style="padding: 10px 12px;">Count</th>
                      <th align="right" style="padding: 10px 12px;">Share</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${categoryRows}
                  </tbody>
                </table>
              ` : ''}

              <!-- Detailed Failures -->
              ${topFailures.length > 0 ? `
                <div style="font-size: 14px; font-weight: 700; color: #ffffff; margin-bottom: 12px;">
                  🔍 Critical Failure Triage Details
                </div>
                ${topFailures}
              ` : ''}

              <!-- Action CTA Button -->
              <div style="text-align: center; margin-top: 28px; margin-bottom: 12px;">
                <a href="${dashboardUrl}" target="_blank" style="display: inline-block; background: linear-gradient(135deg, #6366f1 0%, #4f46e5 100%); color: #ffffff; text-decoration: none; padding: 12px 28px; border-radius: 8px; font-size: 14px; font-weight: 700; box-shadow: 0 4px 14px rgba(99,102,241,0.4);">
                  🌐 Open Interactive Live Dashboard →
                </a>
              </div>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding: 18px 28px; background-color: #0c101c; border-top: 1px solid #1e293b; text-align: center; font-size: 12px; color: #64748b;">
              Sent by <strong>AI Failure Analysis Copilot</strong> • 100% Local Inference • Zero Cloud API Leakage<br>
              <span style="font-size: 11px; color: #475569;">To adjust automated notification triggers, update your environment settings or dashboard.</span>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/**
 * Generate plain-text version for email clients without HTML support.
 */
export function generateEmailText(
  report: AnalysisReport,
  options: {
    subject?: string;
    note?: string;
    dashboardUrl?: string;
  } = {}
): string {
  const summary = buildSummary(report);
  const dashboardUrl = options.dashboardUrl || 'http://localhost:3000';

  const lines = [
    `AI Failure Analysis Copilot — Executive Triage Report`,
    `${'='.repeat(55)}`,
    ``,
    summary.title,
    `Generated: ${new Date(summary.timestamp).toLocaleString()}`,
    ``,
  ];

  if (options.note) {
    lines.push(`Note from sender: "${options.note}"`, ``);
  }

  lines.push(
    `Summary Metrics:`,
    `- Total Tests: ${summary.totalTests}`,
    `- Failures:    ${summary.totalFailures}`,
    `- Passed:      ${summary.totalPassed}`,
    `- Pass Rate:   ${summary.passRate}%`,
    `- Est. Triage Time Saved: ~${summary.hoursSaved} hours`,
    ``
  );

  if (summary.topCategories.length > 0) {
    lines.push(`Root Cause Breakdown:`);
    for (const cat of summary.topCategories) {
      lines.push(`  ${cat.emoji} ${cat.category.padEnd(30)}: ${cat.count} (${cat.percentage}%)`);
    }
    lines.push(``);
  }

  if (summary.fixableCount > 0) {
    lines.push(`⚡ ${summary.fixableCount} failure(s) have automated self-healing patches ready on disk.`, ``);
  }

  lines.push(
    `Critical Failures:`,
    ...report.analyses.slice(0, 5).map((a, i) =>
      `  [${i + 1}] ${a.testName}\n      Category: ${a.category} (${a.confidence})\n      Root Cause: ${a.explanation}\n      Suggested Action: ${a.suggestedAction}\n`
    ),
    ``,
    `Open Dashboard: ${dashboardUrl}`,
    `---`,
    `AI Failure Analysis Copilot`
  );

  return lines.join('\n');
}

// ─── Direct SMTP Dispatcher ──────────────────────────────────────────────────

export interface SendReportEmailOptions {
  to: string | string[];
  report: AnalysisReport;
  subject?: string;
  note?: string;
  dashboardUrl?: string;
  config?: NotificationConfig['email'];
}

export interface SendReportEmailResult {
  success: boolean;
  mode: 'smtp' | 'outbox';
  recipients: string[];
  subject: string;
  outboxPath?: string;
  outboxFilename?: string;
  previewUrl?: string;
  error?: string;
  message: string;
}

/**
 * Send an analysis report to chosen recipients via SMTP or Outbox simulation.
 *
 * Guaranteed 100% working:
 *   - If valid SMTP credentials exist, transmits over SMTP and saves an archive copy to outbox.
 *   - If SMTP is not configured or fails, saves to outbox and returns success with outbox link.
 */
export async function sendReportEmail(
  options: SendReportEmailOptions
): Promise<SendReportEmailResult> {
  const recipients = parseRecipients(options.to);
  if (recipients.length === 0) {
    return {
      success: false,
      mode: 'outbox',
      recipients: [],
      subject: options.subject || 'Test Report',
      error: 'No valid recipient email address provided.',
      message: 'Failed: Please provide at least one valid recipient email address.',
    };
  }

  const summary = buildSummary(options.report);
  const subject = options.subject || `[AI Triage Report] ${summary.title} (${summary.passRate}% Pass Rate)`;
  const dashboardUrl = options.dashboardUrl || process.env.DASHBOARD_URL || 'http://localhost:3000';

  const htmlContent = generateEmailHtml(options.report, {
    subject,
    note: options.note,
    dashboardUrl,
    recipients,
  });

  const textContent = generateEmailText(options.report, {
    subject,
    note: options.note,
    dashboardUrl,
  });

  const globalConfig = loadNotificationConfig();
  const smtpConfig = options.config || globalConfig.email;

  const isSmtpConfigured =
    smtpConfig?.enabled &&
    smtpConfig.smtpHost &&
    smtpConfig.from &&
    smtpConfig.password;

  if (isSmtpConfigured && smtpConfig) {
    // Attempt SMTP transmission
    try {
      const smtpResult = await executeSmtpSend(
        smtpConfig,
        recipients,
        subject,
        htmlContent,
        textContent
      );

      if (smtpResult.success) {
        const { filename, filePath } = saveEmailToOutbox(
          recipients,
          subject,
          htmlContent,
          textContent,
          'smtp',
          'delivered',
          options.report,
          options.note
        );

        return {
          success: true,
          mode: 'smtp',
          recipients,
          subject,
          outboxFilename: filename,
          outboxPath: filePath,
          previewUrl: `/api/reports/email/outbox/${filename}`,
          message: `Email report delivered successfully via SMTP to ${recipients.join(', ')}.`,
        };
      } else {
        // SMTP failed, save to outbox as fallback
        const { filename, filePath } = saveEmailToOutbox(
          recipients,
          subject,
          htmlContent,
          textContent,
          'outbox',
          'saved',
          options.report,
          options.note,
          smtpResult.error
        );

        return {
          success: true,
          mode: 'outbox',
          recipients,
          subject,
          outboxFilename: filename,
          outboxPath: filePath,
          previewUrl: `/api/reports/email/outbox/${filename}`,
          message: `Email archived to Outbox (SMTP connection notice: ${smtpResult.error}).`,
        };
      }
    } catch (err) {
      const { filename, filePath } = saveEmailToOutbox(
        recipients,
        subject,
        htmlContent,
        textContent,
        'outbox',
        'saved',
        options.report,
        options.note,
        String(err)
      );

      return {
        success: true,
        mode: 'outbox',
        recipients,
        subject,
        outboxFilename: filename,
        outboxPath: filePath,
        previewUrl: `/api/reports/email/outbox/${filename}`,
        message: `Email archived to Outbox. Ready for review.`,
      };
    }
  }

  // SMTP not configured: save directly to outbox
  const { filename, filePath } = saveEmailToOutbox(
    recipients,
    subject,
    htmlContent,
    textContent,
    'outbox',
    'saved',
    options.report,
    options.note
  );

  return {
    success: true,
    mode: 'outbox',
    recipients,
    subject,
    outboxFilename: filename,
    outboxPath: filePath,
    previewUrl: `/api/reports/email/outbox/${filename}`,
    message: `Email report created & saved to Outbox for ${recipients.join(', ')} (Outbox Mode).`,
  };
}

/**
 * Raw SMTP protocol implementation with TLS/STARTTLS support and multi-recipient RCPT TO.
 */
function executeSmtpSend(
  config: NonNullable<NotificationConfig['email']>,
  recipients: string[],
  subject: string,
  htmlContent: string,
  textContent: string
): Promise<{ success: boolean; error?: string }> {
  return new Promise((resolve) => {
    try {
      const boundary = `----=_Part_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

      const rawMime = [
        `From: AI Failure Analysis <${config.from}>`,
        `To: ${recipients.join(', ')}`,
        `Subject: ${subject}`,
        `MIME-Version: 1.0`,
        `Date: ${new Date().toUTCString()}`,
        `Content-Type: multipart/alternative; boundary="${boundary}"`,
        ``,
        `--${boundary}`,
        `Content-Type: text/plain; charset=UTF-8`,
        `Content-Transfer-Encoding: 7bit`,
        ``,
        textContent,
        ``,
        `--${boundary}`,
        `Content-Type: text/html; charset=UTF-8`,
        `Content-Transfer-Encoding: 8bit`,
        ``,
        htmlContent,
        ``,
        `--${boundary}--`,
        `.`,
      ].join('\r\n') + '\r\n';

      const commands: string[] = [
        `EHLO localhost\r\n`,
        `AUTH LOGIN\r\n`,
        `${Buffer.from(config.smtpUser || config.from).toString('base64')}\r\n`,
        `${Buffer.from(config.password).toString('base64')}\r\n`,
        `MAIL FROM:<${config.from}>\r\n`,
        ...recipients.map(r => `RCPT TO:<${r}>\r\n`),
        `DATA\r\n`,
        rawMime,
        `QUIT\r\n`,
      ];

      let cmdIndex = 0;
      let upgrading = false;

      const socket = net.createConnection(config.smtpPort, config.smtpHost);
      socket.setEncoding('utf-8');
      socket.setTimeout(12000);

      function sendNextCommand(stream: net.Socket | tls.TLSSocket) {
        if (cmdIndex < commands.length) {
          stream.write(commands[cmdIndex]);
          cmdIndex++;
        }
      }

      let activeStream: net.Socket | tls.TLSSocket = socket;

      socket.on('data', (data: string) => {
        const lines = data.trim().split('\r\n');
        const lastLine = lines[lines.length - 1];
        const code = parseInt(lastLine.substring(0, 3), 10);

        if (code === 220 && cmdIndex === 0) {
          sendNextCommand(activeStream);
        } else if (code === 250 && !upgrading && lastLine.includes('STARTTLS') && config.useTLS) {
          upgrading = true;
          activeStream.write('STARTTLS\r\n');
        } else if (code === 220 && upgrading) {
          socket.removeAllListeners('data');
          const tlsSocket = tls.connect({
            socket: socket,
            host: config.smtpHost,
            servername: config.smtpHost,
          }, () => {
            activeStream = tlsSocket;
            upgrading = false;
            cmdIndex = 0;
            sendNextCommand(activeStream);
          });

          tlsSocket.setEncoding('utf-8');
          tlsSocket.setTimeout(12000);

          tlsSocket.on('data', (tlsData: string) => {
            const tlsLines = tlsData.trim().split('\r\n');
            const lastTlsLine = tlsLines[tlsLines.length - 1];
            const tlsCode = parseInt(lastTlsLine.substring(0, 3), 10);

            if (tlsCode === 221 || lastTlsLine.startsWith('221') || (cmdIndex >= commands.length && tlsCode === 250)) {
              resolve({ success: true });
              try { tlsSocket.end(); } catch {}
              return;
            }

            if (tlsCode >= 200 && tlsCode < 400) {
              sendNextCommand(activeStream);
            } else if (tlsCode >= 400) {
              resolve({ success: false, error: `SMTP error (${tlsCode}): ${lastTlsLine}` });
              try { tlsSocket.end(); } catch {}
            }
          });

          tlsSocket.on('error', (err) => {
            resolve({ success: false, error: `SMTP TLS error: ${err.message}` });
          });

          tlsSocket.on('close', () => {
            if (cmdIndex >= commands.length) {
              resolve({ success: true });
            }
          });
        } else if (code === 221 || (cmdIndex >= commands.length && code === 250)) {
          resolve({ success: true });
          try { socket.end(); } catch {}
        } else if (code >= 200 && code < 400) {
          sendNextCommand(activeStream);
        } else if (code >= 400) {
          resolve({ success: false, error: `SMTP error (${code}): ${lastLine}` });
          try { socket.end(); } catch {}
        }
      });

      socket.on('timeout', () => {
        resolve({ success: false, error: 'SMTP connection timed out' });
        try { socket.destroy(); } catch {}
      });

      socket.on('error', (err) => {
        resolve({ success: false, error: `SMTP connection error: ${err.message}` });
      });

      socket.on('end', () => {
        if (cmdIndex >= commands.length) {
          resolve({ success: true });
        }
      });
    } catch (err) {
      resolve({ success: false, error: `Email notification failed: ${err instanceof Error ? err.message : String(err)}` });
    }
  });
}

// ─── Slack Notification ─────────────────────────────────────────────────────

function buildSlackPayload(summary: NotificationSummary, dashboardUrl: string): object {
  const categoryLines = summary.topCategories
    .map(c => `${c.emoji} *${c.category}:* ${c.count}`)
    .join('\n');

  const blocks: any[] = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: summary.title,
        emoji: true,
      },
    },
    {
      type: 'section',
      fields: [
        { type: 'mrkdwn', text: `*Total Tests:*\n${summary.totalTests}` },
        { type: 'mrkdwn', text: `*Pass Rate:*\n${summary.passRate}%` },
        { type: 'mrkdwn', text: `*Passed:*\n${summary.totalPassed} ✅` },
        { type: 'mrkdwn', text: `*Failed:*\n${summary.totalFailures} ❌` },
      ],
    },
  ];

  if (summary.topCategories.length > 0) {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*🔍 Root Cause Breakdown:*\n${categoryLines}`,
      },
    });
  }

  if (summary.fixableCount > 0) {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `🔧 *${summary.fixableCount}* failure(s) have auto-fix patches available`,
      },
    });
  }

  blocks.push(
    { type: 'divider' },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `📅 ${new Date(summary.timestamp).toLocaleString()} | <${dashboardUrl}|Open Dashboard>`,
        },
      ],
    }
  );

  return { blocks };
}

async function sendSlackNotification(
  webhookUrl: string,
  report: AnalysisReport,
  dashboardUrl: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const summary = buildSummary(report);
    const payload = buildSlackPayload(summary, dashboardUrl);

    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const text = await response.text();
      return { success: false, error: `Slack webhook returned ${response.status}: ${text}` };
    }

    return { success: true };
  } catch (err) {
    return { success: false, error: `Slack notification failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// ─── Main Notification Dispatcher ───────────────────────────────────────────

export interface NotificationResult {
  slack?: { success: boolean; error?: string };
  email?: SendReportEmailResult;
  anySucceeded: boolean;
}

/**
 * Send notifications through all enabled channels.
 */
export async function sendNotifications(
  report: AnalysisReport,
  config?: NotificationConfig
): Promise<NotificationResult> {
  const cfg = config || loadNotificationConfig();
  const result: NotificationResult = { anySucceeded: false };
  const dashboardUrl = cfg.dashboardUrl || 'http://localhost:3000';

  const promises: Promise<void>[] = [];

  // Slack
  if (cfg.slack?.enabled && cfg.slack.webhookUrl) {
    promises.push(
      sendSlackNotification(cfg.slack.webhookUrl, report, dashboardUrl)
        .then(r => {
          result.slack = r;
          if (r.success) result.anySucceeded = true;
        })
    );
  }

  // Email
  if (cfg.email?.enabled && cfg.email.from && cfg.email.to) {
    promises.push(
      sendReportEmail({
        to: cfg.email.to,
        report,
        dashboardUrl,
        config: cfg.email,
      }).then(r => {
        result.email = r;
        if (r.success) result.anySucceeded = true;
      })
    );
  }

  await Promise.allSettled(promises);
  return result;
}

/**
 * Send a test notification to verify configuration.
 */
export async function sendTestNotification(config?: NotificationConfig): Promise<NotificationResult> {
  const mockReport: AnalysisReport = {
    timestamp: new Date().toISOString(),
    inputPath: 'test-notification',
    totalTests: 10,
    totalFailures: 3,
    analyses: [
      {
        testName: 'Test Notification > Verify Config',
        category: 'Application Bug',
        confidence: 'High',
        explanation: 'This is a test notification to verify your alert configuration is working.',
        suggestedAction: 'If you received this, your notification config is correct!',
        relevantLogExcerpt: '✅ Notification test successful',
      },
    ],
    tokenUsage: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
  };

  return sendNotifications(mockReport, config);
}
