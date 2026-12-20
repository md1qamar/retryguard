import type {
  AuditReport,
  ProbeReport,
  Severity,
  SimulationReport,
} from '../types.js';

const SEV_TAG: Record<Severity, string> = {
  critical: '[CRITICAL]',
  high: '[HIGH]    ',
  medium: '[MEDIUM]  ',
  low: '[LOW]     ',
};

export function renderAuditTerminal(report: AuditReport): string {
  const lines: string[] = [];
  const s = report.summary;

  lines.push('=== RetryGuard Audit Report ===');
  lines.push(`Target        : ${report.targetDir}`);
  lines.push(
    `Files         : ${s.filesScanned} (${s.tsJsFiles} TS/JS, ${s.pythonFiles} Python)`
  );
  lines.push(
    `Inventory     : ${s.retrySitesFound} retry sites | ${s.sdkClientsFound} SDK/HTTP clients | ${s.compoundChainsFound} compound chains`
  );
  lines.push(
    `Max Amplif.   : ${s.maxEffectiveAttempts === null ? 'UNBOUNDED' : `${s.maxEffectiveAttempts}x`} per logical call`
  );
  lines.push(
    `Score / Gate  : ${s.resilienceScore}/100 | ${s.passed ? 'PASS' : `FAIL (${s.failReason ?? 'threshold exceeded'})`}`
  );
  lines.push(
    `Findings      : ${s.totalFindings} (critical=${s.bySeverity.critical}, high=${s.bySeverity.high}, medium=${s.bySeverity.medium}, low=${s.bySeverity.low})`
  );

  if (report.chains.length > 0) {
    lines.push('');
    lines.push('--- Compound Amplification Chains ---');
    for (const chain of report.chains) {
      const pathStr = chain.nodes
        .map((n) => `${n.library}(${n.attempts ?? '∞'})`)
        .join(' -> ');
      const eff = chain.effectiveAttempts === null ? 'UNBOUNDED' : `${chain.effectiveAttempts}x`;
      const inv = chain.timeoutInversion ? ' [TIMEOUT INVERSION]' : '';
      lines.push(
        `  * ${chain.rootFile}:${chain.rootLine} [${chain.rootFunction}] => ${pathStr} = ${eff}${inv}`
      );
    }
  }

  if (report.findings.length > 0) {
    lines.push('');
    lines.push('--- Findings ---');
    for (const f of report.findings) {
      const amp =
        f.amplificationFactor !== undefined
          ? ` | amp=${f.amplificationFactor === null ? '∞' : `${f.amplificationFactor}x`}`
          : '';
      const cost =
        f.estimatedCostUsd !== undefined ? ` | est=$${f.estimatedCostUsd.toFixed(4)}/err` : '';
      lines.push(
        `${SEV_TAG[f.severity]} ${f.ruleId} ${f.file}:${f.line} (${f.functionName}${amp}${cost})`
      );
      lines.push(`  Title   : ${f.title}`);
      lines.push(`  Detail  : ${f.message}`);
      lines.push(`  Fix     : ${f.remediation}`);
      if (f.patch) {
        lines.push(`  AutoFix : ${f.patch.before}  ==>  ${f.patch.after}`);
      }
    }
  } else {
    lines.push('');
    lines.push('No retry amplification or resilience issues detected.');
  }

  if (report.patches.length > 0) {
    lines.push('');
    lines.push(
      `Auto-fixable patches available: ${report.patches.length} (run "retryguard fix <path> --apply")`
    );
  }

  return lines.join('\n');
}

export function renderSimulationTerminal(report: SimulationReport): string {
  const lines: string[] = [];
  const c = report.config;
  lines.push('=== RetryGuard Chaos Simulation ===');
  lines.push(
    `Profile : outer=${c.outerAttempts} x inner=${c.innerAttempts} (${c.outerAttempts * c.innerAttempts}x) | workers=${c.concurrentWorkers} | cost=$${c.costPerCallUsd.toFixed(3)}/call`
  );
  lines.push(
    `Totals  : ${report.totalVulnerableRequests} vuln requests ($${report.totalVulnerableCostUsd.toFixed(2)}) -> ${report.totalHardenedRequests} hardened requests ($${report.totalHardenedCostUsd.toFixed(2)}) | ${report.overallRequestReductionPercent}% reduction`
  );
  lines.push('');

  for (const sc of report.scenarios) {
    lines.push(`[${sc.scenarioId}] ${sc.name}`);
    lines.push(
      `  Vulnerable : req=${sc.vulnerable.httpRequests} | amp=${sc.vulnerable.amplificationFactor}x | cost=$${sc.vulnerable.wastedCostUsd.toFixed(4)} | collision=${(sc.vulnerable.workerCollisionRate * 100).toFixed(0)}% | zombies=${sc.vulnerable.zombieRequests} | badSpans=${sc.vulnerable.leakedOrPrematureSpans} | dupChunks=${sc.vulnerable.corruptedStreamChunks} | dupMutations=${sc.vulnerable.duplicateMutations}`
    );
    lines.push(
      `  Hardened   : req=${sc.hardened.httpRequests} | amp=${sc.hardened.amplificationFactor}x | cost=$${sc.hardened.wastedCostUsd.toFixed(4)} | collision=${(sc.hardened.workerCollisionRate * 100).toFixed(0)}% | zombies=${sc.hardened.zombieRequests} | badSpans=${sc.hardened.leakedOrPrematureSpans} | dupChunks=${sc.hardened.corruptedStreamChunks} | dupMutations=${sc.hardened.duplicateMutations}`
    );
    lines.push(`  Impact     : ${sc.reductionPercent}% fewer requests — ${sc.summary}`);
  }

  return lines.join('\n');
}

export function renderProbeTerminal(report: ProbeReport): string {
  const lines: string[] = [];
  lines.push('=== RetryGuard Live Local HTTP Chaos Probe ===');
  lines.push(`Loopback Target : ${report.serverUrl}`);
  lines.push(`Probe Verdict   : ${report.passed ? 'VERIFIED' : 'FAILED'}`);
  lines.push('');

  for (const sc of report.scenarios) {
    lines.push(`[${sc.id}] ${sc.label}`);
    lines.push(
      `  Vulnerable : requests=${sc.vulnerableRequests} statuses=[${sc.vulnerableStatusTrace.join(', ')}] dupMutations=${sc.duplicateIdempotencyCollisions}`
    );
    lines.push(
      `  Hardened   : requests=${sc.hardenedRequests} statuses=[${sc.hardenedStatusTrace.join(', ')}] spanState=${sc.hardenedStreamSpanState}`
    );
    lines.push(`  Result     : ${sc.detail}`);
  }

  return lines.join('\n');
}
