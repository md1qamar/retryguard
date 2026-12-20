import type { AuditReport } from '../types.js';

export function renderAuditMarkdown(report: AuditReport): string {
  const s = report.summary;
  const lines: string[] = [];

  lines.push(`## RetryGuard Audit Summary — ${s.passed ? 'PASS' : 'FAIL'}`);
  lines.push('');
  lines.push(`| Metric | Value |`);
  lines.push(`| --- | --- |`);
  lines.push(`| Files Scanned | ${s.filesScanned} (${s.tsJsFiles} TS/JS, ${s.pythonFiles} Python) |`);
  lines.push(`| Retry Sites / SDK Clients | ${s.retrySitesFound} / ${s.sdkClientsFound} |`);
  lines.push(`| Compound Chains | ${s.compoundChainsFound} |`);
  lines.push(
    `| Max Effective Amplification | ${s.maxEffectiveAttempts === null ? 'UNBOUNDED' : `${s.maxEffectiveAttempts}x`} |`
  );
  lines.push(`| Resilience Score | **${s.resilienceScore}/100** |`);
  lines.push(
    `| Findings | ${s.totalFindings} (Critical: ${s.bySeverity.critical}, High: ${s.bySeverity.high}, Medium: ${s.bySeverity.medium}, Low: ${s.bySeverity.low}) |`
  );

  if (report.chains.length > 0) {
    lines.push('');
    lines.push('### Compound Amplification Chains');
    lines.push('');
    lines.push('| Root Function | Location | Call Chain | Effective Amplification | Timeout Inversion |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const c of report.chains) {
      const chainText = c.nodes
        .map((n) => `${n.library} (${n.attempts ?? '∞'})`)
        .join(' → ');
      lines.push(
        `| \`${c.rootFunction}\` | \`${c.rootFile}:${c.rootLine}\` | ${chainText} | **${c.effectiveAttempts ?? 'UNBOUNDED'}x** | ${c.timeoutInversion ? 'Yes' : 'No'} |`
      );
    }
  }

  if (report.findings.length > 0) {
    lines.push('');
    lines.push('### Findings');
    lines.push('');
    lines.push('| Severity | Rule | Location | Summary |');
    lines.push('| --- | --- | --- | --- |');
    for (const f of report.findings) {
      lines.push(
        `| **${f.severity.toUpperCase()}** | \`${f.ruleId}\` | \`${f.file}:${f.line}\` | ${f.message.replace(/\|/g, '\\|')} |`
      );
    }
  }

  if (report.patches.length > 0) {
    lines.push('');
    lines.push('<details>');
    lines.push(`<summary>Suggested Safe Auto-Patches (${report.patches.length})</summary>`);
    lines.push('');
    for (const p of report.patches) {
      lines.push(`- **${p.file}:${p.line}** (${p.ruleId}): ${p.description}`);
      lines.push('```diff');
      lines.push(`- ${p.before}`);
      lines.push(`+ ${p.after}`);
      lines.push('```');
    }
    lines.push('</details>');
  }

  return lines.join('\n');
}
