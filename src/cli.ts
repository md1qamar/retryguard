#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { auditCodebase } from './analyzer/auditor.js';
import { previewOrApplyPatches } from './analyzer/patcher.js';
import { RULE_LIST } from './catalog/rules.js';
import { SDK_PROFILES } from './catalog/sdk-profiles.js';
import { formatDemoTerminal, runDemo } from './demo.js';
import { renderAuditHtml } from './reporters/html.js';
import { renderAuditMarkdown } from './reporters/markdown.js';
import { renderAuditSarif } from './reporters/sarif.js';
import {
  renderAuditTerminal,
  renderProbeTerminal,
  renderSimulationTerminal,
} from './reporters/terminal.js';
import { runChaosSimulation, runLiveHttpProbe } from './sim/chaos-engine.js';
import type { Severity } from './types.js';

const VERSION = '0.1.0';

function printHelp(): void {
  console.log(`retryguard v${VERSION} — Zero-LLM retry amplification & resilience auditor

Usage:
  retryguard audit [path] [options]   Audit TS/JS/Python files for retry storms & stream span bugs
  retryguard fix [path] [options]     Preview (--dry-run) or apply (--apply) safe AST patches
  retryguard sim [options]            Run deterministic chaos amplification & jitter simulation
  retryguard probe [options]          Run live loopback HTTP & SSE fault-injection probe
  retryguard demo [options]           Run full offline demo (audit + diff + live probe + sim)
  retryguard rules [options]          List all rules (RG001-RG010) and tracked SDK defaults

Audit Options:
  --format <fmt>       Output format: terminal | json | markdown | sarif | html (default: terminal)
  --out <file>         Write output to file instead of stdout
  --max-raf <n>        Fail CI gate if effective retry amplification exceeds <n>
  --fail-on <sev>      Minimum severity to exit 1: critical | high | medium | low (default: high)
  --cost-per-call <n>  Estimated USD cost per LLM/API call for blast-radius estimates (default: 0.02)
  --exclude <list>     Comma-separated path substrings to ignore

Fix Options:
  --apply              Write safe patches to disk (default is dry-run preview)
  --format <fmt>       terminal | json

Simulation Options:
  --outer <n>          Outer retry attempts (default: 3)
  --inner <n>          Inner SDK attempts (default: 3)
  --workers <n>        Concurrent workers for thundering-herd test (default: 10)
  --cost <usd>         Cost per API call in USD (default: 0.02)
  --format <fmt>       terminal | json`);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function writeOutput(text: string, outPath: string | undefined): void {
  if (outPath) {
    const resolved = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, text, 'utf8');
    console.log(`Wrote output to ${resolved}`);
  } else {
    console.log(text);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || hasFlag(argv, '--help') || hasFlag(argv, '-h')) {
    printHelp();
    return;
  }
  if (hasFlag(argv, '--version') || hasFlag(argv, '-v')) {
    console.log(VERSION);
    return;
  }

  const cmd = argv[0]!;
  const rest = argv.slice(1);
  const format = (getFlagValue(rest, '--format') ?? 'terminal').toLowerCase();
  const outPath = getFlagValue(rest, '--out');

  if (cmd === 'audit') {
    const targetArg = rest.find((a, idx) => {
      if (a.startsWith('-')) return false;
      const prev = idx > 0 ? rest[idx - 1] : undefined;
      if (
        prev &&
        ['--format', '--out', '--max-raf', '--fail-on', '--cost-per-call', '--exclude'].includes(
          prev
        )
      ) {
        return false;
      }
      return true;
    });
    const targetDir = targetArg ?? '.';

    const maxRafRaw = getFlagValue(rest, '--max-raf');
    const maxRaf = maxRafRaw !== undefined ? Number(maxRafRaw) : undefined;
    const failOnRaw = getFlagValue(rest, '--fail-on')?.toLowerCase() as Severity | undefined;
    const costRaw = getFlagValue(rest, '--cost-per-call');
    const costPerCallUsd = costRaw !== undefined ? Number(costRaw) : undefined;
    const excludeRaw = getFlagValue(rest, '--exclude');
    const exclude = excludeRaw ? excludeRaw.split(',').map((s) => s.trim()) : undefined;

    const report = auditCodebase({
      targetDir,
      ...(maxRaf !== undefined && Number.isFinite(maxRaf) ? { maxRaf } : {}),
      ...(failOnRaw ? { failOn: failOnRaw } : {}),
      ...(costPerCallUsd !== undefined && Number.isFinite(costPerCallUsd)
        ? { costPerCallUsd }
        : {}),
      ...(exclude ? { exclude } : {}),
    });

    let rendered = '';
    if (format === 'json') rendered = JSON.stringify(report, null, 2);
    else if (format === 'markdown' || format === 'md') rendered = renderAuditMarkdown(report);
    else if (format === 'sarif') rendered = renderAuditSarif(report);
    else if (format === 'html') rendered = renderAuditHtml(report);
    else rendered = renderAuditTerminal(report);

    writeOutput(rendered, outPath);
    if (!report.summary.passed) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === 'fix') {
    const targetArg = rest.find((a, idx) => {
      if (a.startsWith('-')) return false;
      const prev = idx > 0 ? rest[idx - 1] : undefined;
      if (prev && ['--format', '--out'].includes(prev)) return false;
      return true;
    });
    const targetDir = targetArg ?? '.';
    const apply = hasFlag(rest, '--apply');
    const report = auditCodebase({ targetDir });
    const res = previewOrApplyPatches(targetDir, report.patches, apply);

    if (format === 'json') {
      writeOutput(JSON.stringify({ apply, ...res }, null, 2), outPath);
      return;
    }

    const lines: string[] = [];
    lines.push(
      `=== RetryGuard Fix (${apply ? 'APPLIED' : 'DRY-RUN'}) ===`
    );
    lines.push(
      `Patches : ${res.patchesApplied} across ${res.filesModified.length} file(s)`
    );
    for (const d of res.diffs) {
      lines.push('');
      lines.push(d.diff);
    }
    if (!apply && res.patchesApplied > 0) {
      lines.push('');
      lines.push(`Re-run with --apply to write these ${res.patchesApplied} patch(es) to disk.`);
    }
    writeOutput(lines.join('\n'), outPath);
    return;
  }

  if (cmd === 'sim') {
    const outerRaw = getFlagValue(rest, '--outer');
    const innerRaw = getFlagValue(rest, '--inner');
    const workersRaw = getFlagValue(rest, '--workers');
    const costRaw = getFlagValue(rest, '--cost');

    const report = runChaosSimulation({
      ...(outerRaw ? { outerAttempts: Number(outerRaw) } : {}),
      ...(innerRaw ? { innerAttempts: Number(innerRaw) } : {}),
      ...(workersRaw ? { concurrentWorkers: Number(workersRaw) } : {}),
      ...(costRaw ? { costPerCallUsd: Number(costRaw) } : {}),
    });

    const rendered =
      format === 'json' ? JSON.stringify(report, null, 2) : renderSimulationTerminal(report);
    writeOutput(rendered, outPath);
    return;
  }

  if (cmd === 'probe') {
    const report = await runLiveHttpProbe();
    const rendered =
      format === 'json' ? JSON.stringify(report, null, 2) : renderProbeTerminal(report);
    writeOutput(rendered, outPath);
    if (!report.passed) process.exitCode = 1;
    return;
  }

  if (cmd === 'demo') {
    const result = await runDemo();
    const rendered =
      format === 'json' ? JSON.stringify(result, null, 2) : formatDemoTerminal(result);
    writeOutput(rendered, outPath);
    return;
  }

  if (cmd === 'rules') {
    if (format === 'json') {
      writeOutput(JSON.stringify({ rules: RULE_LIST, sdkDefaults: SDK_PROFILES }, null, 2), outPath);
      return;
    }
    const lines: string[] = [];
    lines.push('=== RetryGuard Rules (RG001-RG010) ===');
    for (const r of RULE_LIST) {
      lines.push(`[${r.defaultSeverity.toUpperCase()}] ${r.id} — ${r.title}`);
      lines.push(`  ${r.description}`);
      lines.push(`  Fix: ${r.remediation}`);
    }
    lines.push('');
    lines.push('=== Tracked SDK Default Retry Budgets ===');
    for (const p of SDK_PROFILES) {
      lines.push(
        `* ${p.name} (${p.language}): defaultMaxRetries=${p.defaultMaxRetries} (${p.defaultAttempts} attempts) | option=${p.retryOptionNames.join(', ')}`
      );
    }
    writeOutput(lines.join('\n'), outPath);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exitCode = 2;
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`retryguard error: ${msg}`);
  process.exitCode = 1;
});
