import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'node:url';
import { spawn, ChildProcess } from 'node:child_process';
import { applyCodeFix } from '../autofix/diff-generator.js';
import { getFlakyTestMetrics, recordAnalysisRun, getAnalysisRuns, getRunById, getPassRateTrend, getTopFailingTests, getCategoryTrend } from '../db/history.js';
import { parseTestResults } from '../parsers/index.js';
import { analyzeBatch } from '../llm/batch-analyzer.js';
import { generateMarkdownReport } from '../report/markdown-report.js';
import { generateHtmlReport } from '../report/html-report.js';
import { generateJUnitXML } from '../report/junit-report.js';
import { generateGitHubSummary } from '../report/github-summary.js';
import { compareRuns } from '../analysis/run-comparator.js';
import { sendNotifications, sendTestNotification, loadNotificationConfig, sendReportEmail, generateEmailHtml, getOutboxHistory, getOutboxEmailHtml, saveEmailConfigToEnv } from '../notifications/notifier.js';
import { AnalysisReport, CodeFixSuggestion } from '../types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function startDashboardServer(
  port: number = 3000,
  latestReport?: AnalysisReport
): express.Express {
  const app = express();
  app.use(express.json({ limit: '50mb' }));
  app.use('/docs', express.static(path.resolve(process.cwd(), 'docs')));
  app.get('/presentation', (_req, res) => {
    const presentationPath = path.resolve(process.cwd(), 'docs/PRESENTATION.html');
    if (fs.existsSync(presentationPath)) {
      return res.type('html').send(fs.readFileSync(presentationPath, 'utf-8'));
    }
    res.status(404).send('Presentation not found.');
  });

  let currentReport: AnalysisReport | null | undefined = latestReport;

  // ─── Test Runner State ──────────────────────────────────────────────
  let testProcess: ChildProcess | null = null;
  let testRunning = false;
  let testOutputBuffer: string[] = [];
  let testExitCode: number | null = null;
  const sseClients: express.Response[] = [];

  // ─── Analysis State ─────────────────────────────────────────────────
  let analysisRunning = false;
  let analysisAbortController: AbortController | null = null;

  function broadcastSSE(data: string) {
    const message = `data: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try { client.write(message); } catch {}
    }
  }

  function broadcastSSEEvent(event: string, data: any) {
    const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try { client.write(message); } catch {}
    }
  }

  function killTestProcess() {
    if (testProcess) {
      try {
        if (process.platform === 'win32' && testProcess.pid) {
          spawn('taskkill.exe', ['/F', '/T', '/PID', String(testProcess.pid)]);
        } else {
          testProcess.kill('SIGTERM');
        }
      } catch {}
    }
    testRunning = false;
    testProcess = null;
  }

  function stopOngoingAnalysis() {
    if (analysisAbortController) {
      try {
        analysisAbortController.abort();
      } catch {}
    }
    analysisRunning = false;
    analysisAbortController = null;
  }

  // ─── API: Clear Dashboard / Results ─────────────────────────────────
  app.post('/api/clear-dashboard', (req, res) => {
    try {
      killTestProcess();
      stopOngoingAnalysis();
      currentReport = null; // Explicitly marked cleared
      testOutputBuffer = [];
      testExitCode = null;

      // Only remove report files if explicitly requested
      if (req.body?.clearReports === true || req.query?.clearReports === 'true') {
        const outputDir = path.resolve(process.cwd(), 'output');
        if (fs.existsSync(outputDir)) {
          const filesToClean = [
            'real-test-report.json',
            'real-test-report.html',
            'real-test-report.md',
            'sample-report.json',
            'sample-report.html',
            'sample-report.md',
            'report.json',
            'report.html',
            'report.md',
          ];
          for (const file of filesToClean) {
            const filePath = path.join(outputDir, file);
            if (fs.existsSync(filePath)) {
              try { fs.unlinkSync(filePath); } catch {}
            }
          }
        }
      }

      // Only delete results.json if explicitly requested (e.g. factory reset)
      if (req.body?.clearResults === true || req.query?.clearResults === 'true') {
        const testResultsPath = path.resolve(process.cwd(), 'real-tests/test-results/results.json');
        if (fs.existsSync(testResultsPath)) {
          try { fs.unlinkSync(testResultsPath); } catch {}
        }
      }

      broadcastSSEEvent('dashboard-cleared', { message: 'Dashboard cleared.' });

      res.json({ success: true, message: 'Dashboard and previous results cleared successfully.' });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  // ─── API: Get Latest Report ────────────────────────────────────────
  app.get('/api/report', (_req, res) => {
    if (currentReport === null) {
      return res.status(404).json({ error: 'Dashboard has been cleared. Run tests or analysis to populate.' });
    }
    if (currentReport) {
      return res.json(currentReport);
    }
    // Try loading latest saved report JSON from disk first
    const jsonPath = path.resolve(process.cwd(), 'output/real-test-report.json');
    if (fs.existsSync(jsonPath)) {
      try {
        const report = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
        currentReport = report;
        return res.json(report);
      } catch { /* fall through */ }
    }
    res.status(404).json({ error: 'No analysis report found. Run analysis first.' });
  });

  // ─── API: Get Flaky Metrics ────────────────────────────────────────
  app.get('/api/flaky', (_req, res) => {
    try {
      const metrics = getFlakyTestMetrics();
      res.json(metrics);
    } catch (err) {
      res.json([]);
    }
  });

  // ─── Applied Fixes State & Persistence ──────────────────────────────
  const APPLIED_FIXES_PATH = path.resolve(process.cwd(), 'output/applied-fixes.json');

  interface AppliedFixRecord {
    id: string;
    testName: string;
    testFile: string;
    targetFile: string;
    category: string;
    codeFix: CodeFixSuggestion;
    appliedAt: string;
    verificationStatus: 'pending' | 'running' | 'passed' | 'failed';
    lastVerifiedAt?: string;
    verificationOutput?: string;
  }

  function getAppliedFixes(): AppliedFixRecord[] {
    if (!fs.existsSync(APPLIED_FIXES_PATH)) return [];
    try {
      const raw = fs.readFileSync(APPLIED_FIXES_PATH, 'utf-8');
      return JSON.parse(raw);
    } catch {
      return [];
    }
  }

  function saveAppliedFixes(fixes: AppliedFixRecord[]): void {
    try {
      const dir = path.dirname(APPLIED_FIXES_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(APPLIED_FIXES_PATH, JSON.stringify(fixes, null, 2), 'utf-8');
    } catch (err) {
      console.error('Failed to save applied fixes:', err);
    }
  }

  function recordAppliedFix(
    codeFix: CodeFixSuggestion,
    testName?: string,
    testFile?: string,
    category?: string
  ): AppliedFixRecord {
    const fixes = getAppliedFixes();
    const normalizedTarget = path.normalize(codeFix.targetFile);
    const relFile = testFile || path.relative(path.resolve(process.cwd(), 'real-tests'), normalizedTarget).replace(/\\/g, '/');
    const tName = testName || path.basename(normalizedTarget);

    const existingIdx = fixes.findIndex(f => f.targetFile === codeFix.targetFile && (!testName || f.testName === testName));

    const record: AppliedFixRecord = {
      id: existingIdx >= 0 ? fixes[existingIdx].id : `fix_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      testName: tName,
      testFile: relFile,
      targetFile: codeFix.targetFile,
      category: category || 'Locator/Selector Issue',
      codeFix,
      appliedAt: new Date().toISOString(),
      verificationStatus: 'pending',
      lastVerifiedAt: undefined,
      verificationOutput: undefined,
    };

    if (existingIdx >= 0) {
      fixes[existingIdx] = record;
    } else {
      fixes.push(record);
    }

    saveAppliedFixes(fixes);
    return record;
  }

  // ─── API: Apply Code Fix ───────────────────────────────────────────
  app.post('/api/apply-fix', (req, res) => {
    const { codeFix, testName, testFile, category } = req.body;
    if (!codeFix) {
      return res.status(400).json({ success: false, error: 'codeFix payload required' });
    }
    try {
      const success = applyCodeFix(codeFix);
      let record: AppliedFixRecord | null = null;
      if (success) {
        record = recordAppliedFix(codeFix, testName, testFile, category);
      }
      res.json({ success, record, fixedCount: getAppliedFixes().length });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  // ─── API: Apply All Code Fixes ───────────────────────────────────────
  app.post('/api/apply-all-fixes', (_req, res) => {
    if (!currentReport || !currentReport.analyses) {
      const jsonPath = path.resolve(process.cwd(), 'output/real-test-report.json');
      if (fs.existsSync(jsonPath)) {
        try {
          currentReport = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
        } catch { /* ignore */ }
      }
    }

    if (!currentReport?.analyses) {
      return res.status(400).json({ success: false, error: 'No active report loaded.' });
    }

    let appliedCount = 0;
    const records: AppliedFixRecord[] = [];
    for (const a of currentReport.analyses) {
      if (a.codeFix && applyCodeFix(a.codeFix)) {
        appliedCount++;
        const rec = recordAppliedFix(a.codeFix, a.testName, (a as any).testFile || a.codeFix.targetFile, a.category);
        records.push(rec);
      }
    }
    res.json({ success: true, appliedCount, fixedTests: getAppliedFixes() });
  });

  // ─── API: Get Fixed Tests ───────────────────────────────────────────
  app.get('/api/fixed-tests', (_req, res) => {
    res.json({ fixedTests: getAppliedFixes() });
  });

  // ─── API: Revert Specific or All Fixes ──────────────────────────────
  app.post('/api/revert-fix', (req, res) => {
    const { id } = req.body || {};
    const fixes = getAppliedFixes();

    if (id) {
      const target = fixes.find(f => f.id === id);
      if (!target) return res.status(404).json({ success: false, error: 'Fix not found' });

      const bakFile = `${target.targetFile}.bak`;
      if (fs.existsSync(bakFile)) {
        try {
          fs.copyFileSync(bakFile, target.targetFile);
          fs.unlinkSync(bakFile);
        } catch (err) {
          console.error(`Failed to restore ${bakFile}:`, err);
        }
      }
      const remaining = fixes.filter(f => f.id !== id);
      saveAppliedFixes(remaining);
      return res.json({ success: true, remainingCount: remaining.length });
    } else {
      for (const f of fixes) {
        const bakFile = `${f.targetFile}.bak`;
        if (fs.existsSync(bakFile)) {
          try {
            fs.copyFileSync(bakFile, f.targetFile);
            fs.unlinkSync(bakFile);
          } catch {}
        }
      }
      saveAppliedFixes([]);
      return res.json({ success: true, remainingCount: 0 });
    }
  });

  // ─── API: Clear Fixed Tests List ────────────────────────────────────
  app.post('/api/clear-fixed-tests', (_req, res) => {
    saveAppliedFixes([]);
    res.json({ success: true });
  });

  // ─── API: Verify Fixed Tests (Targeted Run) ─────────────────────────
  app.post('/api/verify-fixed-tests', (req, res) => {
    if (testRunning) {
      return res.status(409).json({
        success: false,
        message: 'A test run or verification is already in progress.',
        alreadyRunning: true,
      });
    }

    const { ids, headed } = req.body || {};
    const allFixes = getAppliedFixes();
    const targetFixes = ids && Array.isArray(ids) && ids.length > 0
      ? allFixes.filter(f => ids.includes(f.id))
      : allFixes;

    if (targetFixes.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'No fixed tests found to verify. Please apply a code fix first.',
      });
    }

    // Mark target fixes as running
    for (const f of targetFixes) {
      f.verificationStatus = 'running';
    }
    saveAppliedFixes(allFixes);

    // Collect distinct spec files relative to real-tests/
    const realTestsDir = path.resolve(process.cwd(), 'real-tests');
    const specFilesSet = new Set<string>();
    const testTitles: string[] = [];

    for (const f of targetFixes) {
      const rel = path.relative(realTestsDir, f.targetFile).replace(/\\/g, '/');
      specFilesSet.add(rel);

      const parts = f.testName.split(' > ');
      const title = parts[parts.length - 1].trim();
      if (title) {
        testTitles.push(title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      }
    }

    const specFiles = Array.from(specFilesSet);
    const filterArg = testTitles.length > 0 ? `(${testTitles.join('|')})` : '';

    const isWindows = process.platform === 'win32';
    testOutputBuffer = [];
    testExitCode = null;

    const spawnEnv: Record<string, string> = { ...process.env } as Record<string, string>;
    if (headed) {
      spawnEnv['PLAYWRIGHT_HEADED'] = '1';
    }

    // Resolve playwright CLI inside real-tests
    let playwrightCli = path.resolve(realTestsDir, 'node_modules/@playwright/test/cli.js');
    const hasDirectCli = fs.existsSync(playwrightCli);

    const spawnExecutable = hasDirectCli ? process.execPath : (isWindows ? 'npm.cmd' : 'npm');
    const spawnCwd = hasDirectCli ? realTestsDir : process.cwd();
    const spawnArgs: string[] = hasDirectCli
      ? [playwrightCli, 'test', ...specFiles]
      : ['--prefix', 'real-tests', 'test', '--', ...specFiles];

    if (filterArg) {
      spawnArgs.push('-g', filterArg);
    }
    if (headed && hasDirectCli) {
      spawnArgs.push('--headed');
    }

    const modeLabel = headed ? '🖥️ Headed (Live UI Preview)' : '🔇 Headless';
    broadcastSSEEvent('verify-status', {
      running: true,
      message: `🔄 Verifying ${targetFixes.length} fixed test(s) in ${modeLabel} mode...`,
    });
    broadcastSSE(`\n══════════════════════════════════════════════════════════════════════\n`);
    broadcastSSE(`🔄 Starting Fix Verification for ${targetFixes.length} Fixed Test(s) [${modeLabel}]\n`);
    broadcastSSE(`📁 Target Spec Files: ${specFiles.join(', ')}\n`);
    if (filterArg) broadcastSSE(`🎯 Target Test Filter: ${filterArg}\n`);
    broadcastSSE(`══════════════════════════════════════════════════════════════════════\n\n`);

    try {
      testProcess = spawn(spawnExecutable, spawnArgs, {
        cwd: spawnCwd,
        env: spawnEnv,
        shell: !hasDirectCli,
      });

      testRunning = true;
      let fullRunOutput = '';

      testProcess.stdout?.on('data', (data: Buffer) => {
        const text = data.toString();
        testOutputBuffer.push(text);
        fullRunOutput += text;
        broadcastSSE(text);
        broadcastSSEEvent('verify-log', { text });
      });

      testProcess.stderr?.on('data', (data: Buffer) => {
        const text = data.toString();
        testOutputBuffer.push(text);
        fullRunOutput += text;
        broadcastSSE(text);
        broadcastSSEEvent('verify-log', { text });
      });

      testProcess.on('close', (code: number | null) => {
        testRunning = false;
        testExitCode = code;
        testProcess = null;

        const currentFixes = getAppliedFixes();
        for (const target of targetFixes) {
          const match = currentFixes.find(f => f.id === target.id);
          if (match) {
            match.lastVerifiedAt = new Date().toISOString();
            match.verificationOutput = fullRunOutput;
            if (code === 0) {
              match.verificationStatus = 'passed';
            } else {
              const parts = match.testName.split(' > ');
              const title = parts[parts.length - 1].trim();
              const escapedTitle = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              const passedRegex = new RegExp(`ok\\s+\\d+\\s+.*${escapedTitle}`, 'i');
              const failedRegex = new RegExp(`x\\s+\\d+\\s+.*${escapedTitle}`, 'i');
              if (passedRegex.test(fullRunOutput) && !failedRegex.test(fullRunOutput)) {
                match.verificationStatus = 'passed';
              } else {
                match.verificationStatus = 'failed';
              }
            }
          }
        }
        saveAppliedFixes(currentFixes);

        const passedCount = targetFixes.filter(f => {
          const updated = currentFixes.find(c => c.id === f.id);
          return updated?.verificationStatus === 'passed';
        }).length;

        const resultMsg = passedCount === targetFixes.length
          ? `🎉 ALL ${passedCount} FIXED TEST(S) PASSED VERIFICATION!`
          : `⚠️ ${passedCount}/${targetFixes.length} fixed tests passed.`;

        broadcastSSE(`\n══════════════════════════════════════════════════════════════════════\n`);
        broadcastSSE(`${resultMsg}\n`);
        broadcastSSE(`══════════════════════════════════════════════════════════════════════\n\n`);

        broadcastSSEEvent('verify-done', {
          exitCode: code,
          message: resultMsg,
          passedCount,
          totalCount: targetFixes.length,
          fixedTests: currentFixes,
        });
      });

      testProcess.on('error', (err: Error) => {
        testRunning = false;
        testProcess = null;
        broadcastSSE(`\n❌ Failed to spawn verification process: ${err.message}\n`);
        broadcastSSEEvent('verify-done', { exitCode: -1, message: err.message, fixedTests: getAppliedFixes() });
      });

      res.json({
        success: true,
        message: `Verification started for ${targetFixes.length} fixed test(s).`,
        count: targetFixes.length,
        specFiles,
      });
    } catch (err: any) {
      testRunning = false;
      testProcess = null;
      res.status(500).json({ success: false, error: `Failed to spawn verification: ${err.message}` });
    }
  });

  // ─── API: Serve Failure Screenshot ─────────────────────────────────
  app.get('/api/screenshot', (req, res) => {
    const rawPath = req.query.path as string;
    if (!rawPath) return res.status(400).send('Missing path parameter');
    const resolvedPath = path.resolve(rawPath);
    if (!fs.existsSync(resolvedPath)) {
      return res.status(404).send('Screenshot not found');
    }
    res.sendFile(resolvedPath);
  });

  // ─── API: Run Analysis from UI ─────────────────────────────────────
  // ─── API: Check Input Path Status ───────────────────────────────────
  app.get('/api/check-input', (req, res) => {
    const input = (req.query.path as string) || './real-tests/test-results/results.json';
    const inputPath = path.resolve(process.cwd(), input);
    const exists = fs.existsSync(inputPath);
    let sizeBytes = 0;
    if (exists) {
      try {
        sizeBytes = fs.statSync(inputPath).size;
      } catch {}
    }
    res.json({
      exists,
      path: input,
      resolvedPath: inputPath,
      sizeBytes,
    });
  });

  // ─── API: Run Analysis from UI ─────────────────────────────────────
  app.post('/api/analyze', async (req, res) => {
    if (analysisRunning) {
      return res.status(409).json({
        success: false,
        alreadyRunning: true,
        error: 'AI Analysis is currently in progress. Please wait for it to complete or click Stop Analysis.',
      });
    }

    const { input, provider, model, dryRun, applyFix: shouldApplyFix, vision } = req.body;

    const inputPath = path.resolve(process.cwd(), input || './real-tests/test-results/results.json');

    if (!fs.existsSync(inputPath)) {
      const isRealTests = inputPath.includes('real-tests');
      const hint = isRealTests
        ? 'Playwright test results not found yet. Please run your tests first under the "🧪 Run Tests" tab, or click "⚡ Run Tests & Analyze" to do both in 1 click.'
        : `Input file not found at: ${inputPath}`;
      return res.status(400).json({
        success: false,
        error: `Input path not found: ${inputPath}\n\n💡 Tip: ${hint}`,
        missingFile: true,
        isRealTests,
      });
    }

    analysisRunning = true;
    analysisAbortController = new AbortController();

    broadcastSSEEvent('analysis-status', { running: true, message: '🚀 Starting AI Failure Analysis...' });

    try {
      // Step 1: Parse
      const { failures, totalTests } = await parseTestResults(inputPath);

      if (failures.length === 0) {
        analysisRunning = false;
        broadcastSSEEvent('analysis-status', { running: false, message: 'All tests passed!' });
        return res.json({
          success: true,
          message: 'All tests passed! No failures to analyze.',
          report: {
            timestamp: new Date().toISOString(),
            inputPath, totalTests, totalFailures: 0,
            analyses: [], tokenUsage: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
          },
        });
      }

      broadcastSSEEvent('analysis-start', { totalFailures: failures.length, totalTests });

      // Step 2: Analyze with real-time SSE progress updates
      const resolvedProvider = (provider || 'ollama') as 'anthropic' | 'ollama';
      const report = await analyzeBatch(
        failures,
        {
          apiKey: process.env.ANTHROPIC_API_KEY || '',
          provider: resolvedProvider,
          model: model || (resolvedProvider === 'ollama' ? (process.env.OLLAMA_MODEL || 'qwen3:1.7b') : 'claude-sonnet-4-20250514'),
          ollamaUrl: process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434',
          dryRun: dryRun || false,
          vision: vision || false,
        },
        inputPath,
        totalTests,
        (progress) => {
          broadcastSSEEvent('analysis-progress', progress);
        },
        analysisAbortController.signal
      );

      // Step 3: Save reports
      const outputDir = path.resolve(process.cwd(), 'output');
      if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

      const basePath = path.join(outputDir, 'real-test-report');
      fs.writeFileSync(`${basePath}.json`, JSON.stringify(report, null, 2), 'utf-8');
      fs.writeFileSync(`${basePath}.md`, generateMarkdownReport(report), 'utf-8');
      fs.writeFileSync(`${basePath}.html`, generateHtmlReport(report), 'utf-8');

      // Step 4: Optional apply fix
      let appliedFixesCount = 0;
      if (shouldApplyFix) {
        for (const a of report.analyses) {
          if (a.codeFix && applyCodeFix(a.codeFix)) {
            appliedFixesCount++;
          }
        }
      }

      currentReport = report;

      // Record run in history DB
      const runId = recordAnalysisRun(report);
      console.log(`Analysis run recorded: ${runId}`);

      // Send notifications if configured
      const notifyConfig = loadNotificationConfig();
      if (notifyConfig.slack?.enabled || notifyConfig.email?.enabled) {
        sendNotifications(report, notifyConfig).catch(err => {
          console.warn('Notification error:', err);
        });
      }

      broadcastSSEEvent('analysis-done', { totalFailures: report.totalFailures, appliedFixesCount, runId });
      res.json({ success: true, report, appliedFixesCount, runId });
    } catch (err: any) {
      console.error('Analysis error:', err);
      broadcastSSEEvent('analysis-error', { error: err instanceof Error ? err.message : String(err) });
      res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      analysisRunning = false;
      analysisAbortController = null;
      broadcastSSEEvent('analysis-status', { running: false });
    }
  });

  // ─── API: Stop Running Analysis ─────────────────────────────────────
  app.post('/api/analyze/stop', (_req, res) => {
    if (!analysisRunning) {
      return res.status(400).json({ success: false, error: 'No analysis currently in progress.' });
    }
    stopOngoingAnalysis();
    broadcastSSEEvent('analysis-status', { running: false, stopped: true });
    broadcastSSE('\n⏹ Analysis stopped by user.\n');
    res.json({ success: true, message: 'Analysis stopped.' });
  });

  // ─── API: Analysis Status ───────────────────────────────────────────
  app.get('/api/analyze/status', (_req, res) => {
    res.json({
      running: analysisRunning,
    });
  });

  // ─── API: Run Playwright Tests ─────────────────────────────────────
  app.post('/api/run-tests', (req, res) => {
    if (testRunning) {
      // If tests are already running, attach gracefully instead of returning 409 error
      return res.json({
        success: true,
        message: 'Tests are already running. Attaching to live stream...',
        alreadyRunning: true,
      });
    }

    const isWindows = process.platform === 'win32';
    const npmCmd = isWindows ? 'npm.cmd' : 'npm';
    const headed = req.body?.headed === true;

    try {
      testOutputBuffer = [];
      testExitCode = null;

      // Build environment with optional headed mode
      const spawnEnv: Record<string, string> = { ...process.env } as Record<string, string>;
      if (headed) {
        spawnEnv['PLAYWRIGHT_HEADED'] = '1';
      }

      testProcess = spawn(npmCmd, ['run', 'test:real'], {
        cwd: process.cwd(),
        env: spawnEnv,
        shell: true,
      });

      testRunning = true;

      const modeLabel = headed ? '🖥️ Headed (Live Browser Preview)' : '🔇 Headless';
      broadcastSSEEvent('status', { running: true, message: `🚀 Playwright tests starting in ${modeLabel} mode...` });
      broadcastSSE(`\n🚀 Starting Playwright tests in ${modeLabel} mode...\n`);
      if (headed) {
        broadcastSSE('💡 A Chromium browser window will open on your screen — watch the tests execute live!\n');
      }
      broadcastSSE('📹 Video recordings enabled — replays will be available after tests complete.\n\n');

      testProcess.stdout?.on('data', (data: Buffer) => {
        const text = data.toString();
        testOutputBuffer.push(text);
        broadcastSSE(text);
      });

      testProcess.stderr?.on('data', (data: Buffer) => {
        const text = data.toString();
        testOutputBuffer.push(text);
        broadcastSSE(text);
      });

      testProcess.on('close', (code: number | null) => {
        testRunning = false;
        testExitCode = code;
        testProcess = null;
        const msg = code === 0
          ? '✅ All tests passed!'
          : `❌ Tests completed with exit code ${code}. Some tests may have failed.`;
        broadcastSSE(`\n${msg}\n`);
        broadcastSSE('📹 Test execution videos are now available in the Live Execution Replay panel.\n');
        broadcastSSEEvent('done', { exitCode: code, message: msg, videosReady: true });
      });

      testProcess.on('error', (err: Error) => {
        testRunning = false;
        testProcess = null;
        broadcastSSE(`\n❌ Failed to start tests: ${err.message}\n`);
        broadcastSSEEvent('done', { exitCode: -1, message: err.message });
      });

      res.json({ success: true, message: `Test run started in ${modeLabel} mode.`, headed });
    } catch (err: any) {
      testRunning = false;
      testProcess = null;
      console.error('Failed to spawn test process:', err);
      res.status(500).json({ success: false, error: `Failed to spawn test runner: ${err.message}` });
    }
  });

  // ─── API: List Recorded Test Videos ──────────────────────────────────
  app.get('/api/test-videos', (_req, res) => {
    const testResultsDir = path.resolve(process.cwd(), 'real-tests/test-results');
    if (!fs.existsSync(testResultsDir)) {
      return res.json({ videos: [] });
    }

    try {
      const videos: Array<{ name: string; path: string; size: number; test: string }> = [];

      // Recursively find all .webm video files in test-results
      function findVideos(dir: string) {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            findVideos(fullPath);
          } else if (entry.name.endsWith('.webm')) {
            const stat = fs.statSync(fullPath);
            const relPath = path.relative(testResultsDir, fullPath).replace(/\\/g, '/');
            // Extract test name from parent directory name
            const parentDir = path.basename(path.dirname(fullPath));
            const testName = parentDir
              .replace(/-chromium$/, '')
              .replace(/-retry\d+$/, '')
              .replace(/-/g, ' ')
              .replace(/\b\w/g, c => c.toUpperCase());
            videos.push({
              name: entry.name,
              path: relPath,
              size: stat.size,
              test: testName,
            });
          }
        }
      }

      findVideos(testResultsDir);
      res.json({ videos });
    } catch (err) {
      res.status(500).json({ videos: [], error: String(err) });
    }
  });

  // ─── API: Serve Recorded Test Videos ────────────────────────────────
  const testResultsStaticDir = path.resolve(process.cwd(), 'real-tests/test-results');
  app.use('/api/test-videos/file', express.static(testResultsStaticDir));

  app.get('/api/test-video-stream', (req, res) => {
    const rel = typeof req.query.path === 'string' ? req.query.path : '';
    const full = path.resolve(testResultsStaticDir, rel);
    if (!full.startsWith(testResultsStaticDir) || !fs.existsSync(full)) {
      return res.status(404).json({ error: 'Video not found' });
    }
    res.sendFile(full);
  });

  // ─── API: SSE Stream for Test Output ────────────────────────────────
  app.get('/api/run-tests/stream', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });

    // Send buffered output first
    for (const line of testOutputBuffer) {
      res.write(`data: ${JSON.stringify(line)}\n\n`);
    }

    // Send current status
    if (testRunning) {
      res.write(`event: status\ndata: ${JSON.stringify({ running: true })}\n\n`);
    } else if (testExitCode !== null) {
      res.write(`event: done\ndata: ${JSON.stringify({ exitCode: testExitCode })}\n\n`);
    }

    sseClients.push(res);

    req.on('close', () => {
      const idx = sseClients.indexOf(res);
      if (idx !== -1) sseClients.splice(idx, 1);
    });
  });

  // ─── API: Test Runner Status ────────────────────────────────────────
  app.get('/api/run-tests/status', (_req, res) => {
    res.json({
      running: testRunning,
      exitCode: testExitCode,
      outputLines: testOutputBuffer.length,
    });
  });

  // ─── API: Stop Running Tests ────────────────────────────────────────
  app.post('/api/run-tests/stop', (_req, res) => {
    if (!testRunning && !testProcess) {
      return res.status(400).json({ success: false, error: 'No tests running.' });
    }
    try {
      killTestProcess();
      broadcastSSE('\n⏹ Tests stopped by user.\n');
      broadcastSSEEvent('done', { exitCode: -1, message: 'Stopped by user' });
      res.json({ success: true, message: 'Tests stopped.' });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  // ─── API: List Reports ──────────────────────────────────────────────
  app.get('/api/reports', (_req, res) => {
    const outputDir = path.resolve(process.cwd(), 'output');
    if (!fs.existsSync(outputDir)) {
      return res.json({ reports: [], latestSummary: null });
    }

    try {
      let latestSummary: any = null;
      const jsonReportPath = path.join(outputDir, 'real-test-report.json');
      if (fs.existsSync(jsonReportPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(jsonReportPath, 'utf-8'));
          const total = parsed.totalTests || 0;
          const fails = parsed.totalFailures || 0;
          const passRate = total > 0 ? ((1 - fails / total) * 100).toFixed(1) + '%' : '—';
          latestSummary = {
            title: 'Real Tests AI Failure Analysis',
            totalTests: total,
            totalFailures: fails,
            passRate,
            timestamp: parsed.timestamp || fs.statSync(jsonReportPath).mtime.toISOString(),
            isUpToDate: true,
          };
        } catch {}
      }

      const files = fs.readdirSync(outputDir)
        .filter(f => /\.(html|json|md)$/i.test(f))
        .map(f => {
          const fullPath = path.join(outputDir, f);
          const stat = fs.statSync(fullPath);
          const isRealLatest = f.startsWith('real-test-report');
          return {
            filename: f,
            extension: path.extname(f).replace('.', ''),
            sizeBytes: stat.size,
            sizeFormatted: stat.size > 1024 * 1024
              ? (stat.size / (1024 * 1024)).toFixed(1) + ' MB'
              : (stat.size / 1024).toFixed(1) + ' KB',
            lastModified: stat.mtime.toISOString(),
            isLatest: isRealLatest,
            label: isRealLatest ? '⚡ Latest Run' : 'Historical Archive',
          };
        })
        .sort((a, b) => {
          if (a.isLatest && !b.isLatest) return -1;
          if (!a.isLatest && b.isLatest) return 1;
          return new Date(b.lastModified).getTime() - new Date(a.lastModified).getTime();
        });

      res.json({ reports: files, latestSummary });
    } catch (err) {
      res.status(500).json({ reports: [], latestSummary: null, error: String(err) });
    }
  });

  // ─── API: Delete Report File ────────────────────────────────────────
  app.delete('/api/reports/:filename', (req, res) => {
    const outputDir = path.resolve(process.cwd(), 'output');
    const filename = path.basename(req.params.filename);
    const filePath = path.join(outputDir, filename);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ success: false, error: 'Report not found.' });
    }
    try {
      fs.unlinkSync(filePath);
      res.json({ success: true, message: `Report ${filename} removed.` });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── API: Serve Individual Report File ──────────────────────────────
  app.get('/api/reports/:filename', (req, res) => {
    const outputDir = path.resolve(process.cwd(), 'output');
    const filename = path.basename(req.params.filename); // Sanitize
    const filePath = path.join(outputDir, filename);

    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Report file not found.' });
    }

    const ext = path.extname(filename).toLowerCase();
    if (ext === '.html') {
      res.type('html').send(fs.readFileSync(filePath, 'utf-8'));
    } else if (ext === '.md') {
      res.type('text/plain').send(fs.readFileSync(filePath, 'utf-8'));
    } else if (ext === '.json') {
      res.type('json').send(fs.readFileSync(filePath, 'utf-8'));
    } else {
      res.sendFile(filePath);
    }
  });

  // ─── API: Undo All Fixes (Restore .bak & Git Restore) ──────────────
  app.post('/api/undo-fixes', (_req, res) => {
    const testsDir = path.resolve(process.cwd(), 'real-tests/tests');
    if (!fs.existsSync(testsDir)) {
      return res.status(400).json({ success: false, error: 'Tests directory not found.' });
    }

    try {
      // 1. Restore from any .bak files created during auto-fix
      const files = fs.readdirSync(testsDir);
      let bakRestored = 0;
      for (const file of files) {
        if (file.endsWith('.bak')) {
          const origPath = path.join(testsDir, file.replace(/\.bak$/, ''));
          const bakPath = path.join(testsDir, file);
          try {
            fs.copyFileSync(bakPath, origPath);
            fs.unlinkSync(bakPath);
            bakRestored++;
          } catch {}
        }
      }

      // 2. Also run git checkout -- real-tests/tests/ for tracked files
      const isWindows = process.platform === 'win32';
      const gitCmd = isWindows ? 'git.exe' : 'git';
      const result = spawn(gitCmd, ['checkout', '--', 'real-tests/tests/'], {
        cwd: process.cwd(),
        stdio: 'pipe',
      });

      result.on('close', () => {
        res.json({
          success: true,
          message: `Test files reverted to original clean baseline (${bakRestored} backups restored).`,
        });
      });

      result.on('error', () => {
        // Even if git fails, we already restored any .bak files
        res.json({
          success: true,
          message: `Test files reverted (${bakRestored} backups restored).`,
        });
      });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // NEW FEATURE APIS — Run History, Comparison, Trends, Clusters, Notifications
  // ═══════════════════════════════════════════════════════════════════════════

  // ─── API: List Analysis Runs ────────────────────────────────────────
  app.get('/api/runs', (req, res) => {
    try {
      const limit = parseInt(req.query.limit as string) || 50;
      const runs = getAnalysisRuns(limit);
      res.json({ runs });
    } catch (err) {
      res.status(500).json({ runs: [], error: String(err) });
    }
  });

  // ─── API: Get Specific Run ──────────────────────────────────────────
  app.get('/api/runs/:runId', (req, res) => {
    try {
      const report = getRunById(req.params.runId);
      if (!report) {
        return res.status(404).json({ error: `Run '${req.params.runId}' not found.` });
      }
      res.json(report);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // ─── API: Compare Two Runs ──────────────────────────────────────────
  app.get('/api/runs/compare', (req, res) => {
    try {
      const runIdA = req.query.a as string;
      const runIdB = req.query.b as string;

      if (!runIdA || !runIdB) {
        return res.status(400).json({ error: 'Both query params "a" and "b" (run IDs) are required.' });
      }

      const reportA = getRunById(runIdA);
      const reportB = getRunById(runIdB);

      if (!reportA) return res.status(404).json({ error: `Run '${runIdA}' not found.` });
      if (!reportB) return res.status(404).json({ error: `Run '${runIdB}' not found.` });

      const comparison = compareRuns(reportA, reportB);
      res.json(comparison);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // ─── API: Pass Rate Trend ───────────────────────────────────────────
  app.get('/api/trends/pass-rate', (req, res) => {
    try {
      const limit = parseInt(req.query.limit as string) || 20;
      const trend = getPassRateTrend(limit);
      res.json({ trend });
    } catch (err) {
      res.status(500).json({ trend: [], error: String(err) });
    }
  });

  // ─── API: Top Failing Tests ─────────────────────────────────────────
  app.get('/api/trends/top-failing', (req, res) => {
    try {
      const limit = parseInt(req.query.limit as string) || 10;
      const tests = getTopFailingTests(limit);
      res.json({ tests });
    } catch (err) {
      res.status(500).json({ tests: [], error: String(err) });
    }
  });

  // ─── API: Category Trend ────────────────────────────────────────────
  app.get('/api/trends/categories', (req, res) => {
    try {
      const limit = parseInt(req.query.limit as string) || 20;
      const trend = getCategoryTrend(limit);
      res.json({ trend });
    } catch (err) {
      res.status(500).json({ trend: [], error: String(err) });
    }
  });

  // ─── API: Get Failure Clusters ──────────────────────────────────────
  app.get('/api/clusters', (_req, res) => {
    try {
      if (currentReport?.clusters) {
        return res.json({ clusters: currentReport.clusters });
      }
      // Try loading from latest saved report
      const jsonPath = path.resolve(process.cwd(), 'output/real-test-report.json');
      if (fs.existsSync(jsonPath)) {
        try {
          const report = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
          if (report.clusters) {
            return res.json({ clusters: report.clusters });
          }
        } catch { /* fall through */ }
      }
      res.json({ clusters: [] });
    } catch (err) {
      res.status(500).json({ clusters: [], error: String(err) });
    }
  });

  // ─── API: Download JUnit XML ────────────────────────────────────────
  app.get('/api/reports/junit', (_req, res) => {
    try {
      let report = currentReport;
      if (!report) {
        const jsonPath = path.resolve(process.cwd(), 'output/real-test-report.json');
        if (fs.existsSync(jsonPath)) {
          report = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
        }
      }
      if (!report) {
        return res.status(404).json({ error: 'No analysis report found. Run analysis first.' });
      }
      const xml = generateJUnitXML(report);
      res.type('application/xml').send(xml);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // ─── API: Download GitHub Summary ───────────────────────────────────
  app.get('/api/reports/github-summary', (_req, res) => {
    try {
      let report = currentReport;
      if (!report) {
        const jsonPath = path.resolve(process.cwd(), 'output/real-test-report.json');
        if (fs.existsSync(jsonPath)) {
          report = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
        }
      }
      if (!report) {
        return res.status(404).json({ error: 'No analysis report found. Run analysis first.' });
      }
      const summary = generateGitHubSummary(report);
      res.type('text/markdown').send(summary);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // ─── API: Send Test Notification ────────────────────────────────────
  app.post('/api/notifications/test', async (_req, res) => {
    try {
      const result = await sendTestNotification();
      res.json({
        success: result.anySucceeded,
        results: result,
        config: {
          slackEnabled: loadNotificationConfig().slack?.enabled || false,
          emailEnabled: loadNotificationConfig().email?.enabled || false,
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  // ─── API: Get Notification Config Status ────────────────────────────
  app.get('/api/notifications/config', (_req, res) => {
    const config = loadNotificationConfig();
    res.json({
      slack: {
        enabled: config.slack?.enabled || false,
        configured: !!(config.slack?.webhookUrl),
      },
      email: {
        enabled: config.email?.enabled || false,
        from: config.email?.from || 'alerts@myteam.com',
        smtpHost: config.email?.smtpHost || 'smtp.gmail.com',
        smtpPort: config.email?.smtpPort || 587,
        configured: !!(config.email?.from && config.email?.password),
        useTLS: config.email?.useTLS ?? true,
      },
      dashboardUrl: config.dashboardUrl,
    });
  });

  // ─── API: Save Email & SMTP Configuration ───────────────────────────
  app.post('/api/notifications/config', (req, res) => {
    try {
      const { from, smtpHost, smtpPort, password, enabled, useTLS } = req.body;
      saveEmailConfigToEnv({
        from,
        host: smtpHost,
        port: smtpPort ? parseInt(smtpPort, 10) : undefined,
        password,
        enabled: enabled !== undefined ? Boolean(enabled) : undefined,
        useTLS: useTLS !== undefined ? Boolean(useTLS) : undefined,
      });

      const updated = loadNotificationConfig();
      res.json({
        success: true,
        message: 'Email & SMTP settings saved successfully to .env',
        email: {
          enabled: updated.email?.enabled,
          from: updated.email?.from,
          smtpHost: updated.email?.smtpHost,
          smtpPort: updated.email?.smtpPort,
          configured: !!(updated.email?.from && updated.email?.password),
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  // ─── API: Send Report Email to Chosen Recipients ────────────────────
  app.post('/api/reports/email', async (req, res) => {
    try {
      const { to, subject, note, reportFile, runId, from } = req.body;
      if (!to) {
        return res.status(400).json({ success: false, error: 'Recipient email address (to) is required.' });
      }

      let report: AnalysisReport | null | undefined = null;
      if (runId) {
        report = getRunById(runId);
      } else if (reportFile) {
        const fullPath = path.resolve(process.cwd(), 'output', path.basename(reportFile));
        if (fs.existsSync(fullPath) && fullPath.endsWith('.json')) {
          report = JSON.parse(fs.readFileSync(fullPath, 'utf-8'));
        }
      }

      if (!report) {
        report = currentReport;
      }

      if (!report) {
        const jsonPath = path.resolve(process.cwd(), 'output/real-test-report.json');
        if (fs.existsSync(jsonPath)) {
          try {
            report = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
          } catch {}
        }
      }

      if (!report) {
        return res.status(404).json({ success: false, error: 'No analysis report found to send. Run analysis first.' });
      }

      const globalConfig = loadNotificationConfig();
      const customConfig = from ? { ...globalConfig.email!, from } : undefined;

      const result = await sendReportEmail({
        to,
        report,
        subject,
        note,
        config: customConfig,
      });

      res.json(result);
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  // ─── API: Email History / Outbox List ────────────────────────────────
  app.get('/api/reports/email/history', (_req, res) => {
    try {
      const history = getOutboxHistory(50);
      res.json({ history });
    } catch (err) {
      res.status(500).json({ history: [], error: String(err) });
    }
  });

  // ─── API: Serve Outbox Email HTML ────────────────────────────────────
  app.get('/api/reports/email/outbox/:filename', (req, res) => {
    try {
      const html = getOutboxEmailHtml(req.params.filename);
      if (!html) {
        return res.status(404).send('Outbox email not found.');
      }
      res.type('html').send(html);
    } catch (err) {
      res.status(500).send(String(err));
    }
  });

  // ─── API: Preview Email HTML ─────────────────────────────────────────
  app.post('/api/reports/email/preview', (req, res) => {
    try {
      const { note, reportFile, runId, subject } = req.body;
      let report: AnalysisReport | null | undefined = null;
      if (runId) {
        report = getRunById(runId);
      } else if (reportFile) {
        const fullPath = path.resolve(process.cwd(), 'output', path.basename(reportFile));
        if (fs.existsSync(fullPath) && fullPath.endsWith('.json')) {
          report = JSON.parse(fs.readFileSync(fullPath, 'utf-8'));
        }
      }
      if (!report) report = currentReport;
      if (!report) {
        const jsonPath = path.resolve(process.cwd(), 'output/real-test-report.json');
        if (fs.existsSync(jsonPath)) {
          try { report = JSON.parse(fs.readFileSync(jsonPath, 'utf-8')); } catch {}
        }
      }
      if (!report) {
        return res.status(404).json({ error: 'No report available for preview.' });
      }

      const html = generateEmailHtml(report, { note, subject });
      res.json({ html });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // ─── Serve Dashboard UI ────────────────────────────────────────────
  app.get('/', (_req, res) => {
    // Resolve dashboard.html relative to project root since tsx doesn't copy HTML
    const candidates = [
      path.resolve(process.cwd(), 'src/server/dashboard.html'),
      path.join(__dirname, 'dashboard.html'),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        return res.type('html').send(fs.readFileSync(p, 'utf-8'));
      }
    }
    res.status(500).send('Dashboard HTML not found. Expected at src/server/dashboard.html');
  });

  app.listen(port, () => {
    console.log('');
    console.log('  ┌──────────────────────────────────────────────────┐');
    console.log('  │                                                  │');
    console.log('  │   🤖 AI Failure Analysis Copilot Dashboard       │');
    console.log('  │                                                  │');
    console.log(`  │   🌐 http://localhost:${port}                        │`);
    console.log('  │                                                  │');
    console.log('  │   Pages:                                         │');
    console.log('  │     📊 Dashboard      — Overview & metrics       │');
    console.log('  │     🚨 Failure Triage — Interactive AI analysis  │');
    console.log('  │     📈 Flaky Analytics — History & scores        │');
    console.log('  │     ▶  Run Analysis   — Trigger from browser    │');
    console.log('  │     🧪 Run Tests      — Execute Playwright      │');
    console.log('  │     📑 Reports        — Browse & download       │');
    console.log('  │                                                  │');
    console.log('  └──────────────────────────────────────────────────┘');
    console.log('');
  });

  return app;
}
