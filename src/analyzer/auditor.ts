import fs from 'node:fs';
import path from 'node:path';
import { RULES } from '../catalog/rules.js';
import { SDK_PROFILES } from '../catalog/sdk-profiles.js';
import { detectLanguage, discoverSourceFiles } from '../parsers/common.js';
import { extractPythonFile } from '../parsers/python-extractor.js';
import { extractTypeScriptFile } from '../parsers/ts-extractor.js';
import type {
  AuditOptions,
  AuditReport,
  ExtractedFile,
  Finding,
  PatchHunk,
  RetrySite,
  RuleId,
  SdkInventoryEntry,
  Severity,
} from '../types.js';
import { buildCallGraphAndChains } from './callgraph.js';
import { buildDisableInnerRetryPatch, buildJitterPatch } from './patcher.js';

const SEVERITY_RANK: Record<Severity, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

const SEVERITY_PENALTY: Record<Severity, number> = {
  critical: 18,
  high: 10,
  medium: 5,
  low: 2,
};

export function auditCodebase(options: AuditOptions): AuditReport {
  const resolvedTarget = path.resolve(options.targetDir);
  const rootIsFile = fs.statSync(resolvedTarget).isFile();
  const baseDir = rootIsFile ? path.dirname(resolvedTarget) : resolvedTarget;

  const filePaths = discoverSourceFiles(resolvedTarget, options.exclude ?? []);
  const extractedFiles: ExtractedFile[] = [];

  let tsJsFiles = 0;
  let pythonFiles = 0;

  for (const absPath of filePaths) {
    const lang = detectLanguage(absPath);
    if (!lang) continue;
    const relPath = path.relative(baseDir, absPath).replace(/\\/g, '/');
    const content = fs.readFileSync(absPath, 'utf8');

    if (lang === 'python') {
      pythonFiles++;
      extractedFiles.push(extractPythonFile(absPath, relPath, content));
    } else {
      tsJsFiles++;
      extractedFiles.push(extractTypeScriptFile(absPath, relPath, content, lang));
    }
  }

  const graph = buildCallGraphAndChains(extractedFiles);
  const costPerCallUsd = options.costPerCallUsd ?? 0.02;

  const findings: Finding[] = [];
  const patches: PatchHunk[] = [];
  const seenFindingKeys = new Set<string>();

  function pushFinding(f: Omit<Finding, 'id'>): void {
    const dedupKey = `${f.ruleId}:${f.file}:${f.line}:${f.functionName}`;
    if (seenFindingKeys.has(dedupKey)) return;
    seenFindingKeys.add(dedupKey);
    findings.push({
      ...f,
      id: `F-${String(findings.length + 1).padStart(3, '0')}`,
    });
    if (f.patch) {
      patches.push(f.patch);
    }
  }

  // 1. Evaluate compound amplification chains (RG001, RG002, RG005 timeout inversion)
  for (const chain of graph.chains) {
    const rootNode = chain.nodes[0];
    const leafNode = chain.nodes[chain.nodes.length - 1];
    if (!rootNode || !leafNode) continue;

    // Locate root & leaf RetrySites
    const allSites = extractedFiles.flatMap((ef) => ef.retrySites);
    const rootSite = allSites.find(
      (s) => s.file === rootNode.file && s.line === rootNode.line
    );
    const leafSite = allSites.find(
      (s) => s.file === leafNode.file && s.line === leafNode.line
    );

    const hasSdkOrAdapterLeaf =
      leafNode.kind === 'sdk-client' || leafNode.kind === 'http-adapter';

    const eff = chain.effectiveAttempts;
    const estCost = eff !== null ? Number((eff * costPerCallUsd).toFixed(4)) : undefined;

    const nonSdkLayers = chain.nodes.filter(
      (n) => n.kind !== 'sdk-client' && n.kind !== 'http-adapter'
    );

    if (chain.hasCycle) {
      pushFinding({
        ruleId: 'RG002',
        severity: 'critical',
        title: RULES.RG002.title,
        message: `Recursive call inside retry boundary "${chain.rootFunction}" can amplify attempts without bound.`,
        file: chain.rootFile,
        line: chain.rootLine,
        column: rootSite?.column ?? 1,
        functionName: chain.rootFunction,
        amplificationFactor: null,
        chain: chain.nodes,
        snippet: rootSite?.snippet ?? '',
        remediation: RULES.RG002.remediation,
      });
    } else if (hasSdkOrAdapterLeaf && (eff === null || eff > (rootNode.attempts ?? 1))) {
      const chainText = chain.nodes
        .map((n) => `${n.library}(${n.attempts ?? '∞'})`)
        .join(' -> ');
      const patch = leafSite ? buildDisableInnerRetryPatch(leafSite) : undefined;
      pushFinding({
        ruleId: 'RG001',
        severity: eff === null || eff >= 6 ? 'critical' : 'high',
        title: RULES.RG001.title,
        message: `Compound retry multiplication: ${chainText} produces ${eff ?? 'unbounded'}x requests per logical call (outer ${rootNode.attempts ?? '∞'} x inner ${leafNode.attempts ?? '∞'}).`,
        file: chain.rootFile,
        line: chain.rootLine,
        column: rootSite?.column ?? 1,
        functionName: chain.rootFunction,
        amplificationFactor: eff,
        ...(estCost !== undefined ? { estimatedCostUsd: estCost } : {}),
        chain: chain.nodes,
        snippet: rootSite?.snippet ?? leafSite?.snippet ?? '',
        remediation: RULES.RG001.remediation,
        ...(patch ? { patch } : {}),
      });
    }

    if (!chain.hasCycle && nonSdkLayers.length >= 2) {
      const chainText = chain.nodes
        .map((n) => `${n.library}(${n.attempts ?? '∞'})`)
        .join(' -> ');
      pushFinding({
        ruleId: 'RG002',
        severity: eff === null || eff >= 6 ? 'critical' : 'high',
        title: RULES.RG002.title,
        message: `Nested retry layers across call chain: ${chainText} yields ${eff ?? 'unbounded'}x total attempts.`,
        file: chain.rootFile,
        line: chain.rootLine,
        column: rootSite?.column ?? 1,
        functionName: chain.rootFunction,
        amplificationFactor: eff,
        ...(estCost !== undefined ? { estimatedCostUsd: estCost } : {}),
        chain: chain.nodes,
        snippet: rootSite?.snippet ?? '',
        remediation: RULES.RG002.remediation,
      });
    }

    if (chain.timeoutInversion && chain.outerTimeoutMs !== null && chain.worstCaseWallClockMs !== null) {
      pushFinding({
        ruleId: 'RG005',
        severity: 'high',
        title: 'Timeout inversion: outer deadline expires before inner retries finish',
        message: `Outer timeout (${Math.round(chain.outerTimeoutMs / 1000)}s) is shorter than inner chain worst-case runtime (${Math.round(chain.worstCaseWallClockMs / 1000)}s across ${chain.effectiveAttempts ?? '?'} attempts). Caller aborts while inner SDK retries continue burning tokens as orphaned requests.`,
        file: chain.rootFile,
        line: chain.rootLine,
        column: rootSite?.column ?? 1,
        functionName: chain.rootFunction,
        amplificationFactor: chain.effectiveAttempts,
        snippet: rootSite?.snippet ?? '',
        remediation: RULES.RG005.remediation,
      });
    }
  }

  // 2. Evaluate per-site rules (RG003, RG004, RG005, RG006, RG007, RG008, RG010)
  for (const ef of extractedFiles) {
    for (const site of ef.retrySites) {
      const isSdk = site.kind === 'sdk-client' || site.kind === 'http-adapter';

      // RG003: Non-idempotent side-effects inside retry
      const unkeyedMutations = site.mutationsInside.filter((m) => !m.hasIdempotencyKey);
      if (unkeyedMutations.length > 0 && (site.maxAttempts === null || site.maxAttempts > 1)) {
        const labels = [...new Set(unkeyedMutations.map((m) => m.label))].join(', ');
        pushFinding({
          ruleId: 'RG003',
          severity: unkeyedMutations.some((m) => m.kind === 'payment' || m.kind === 'db-write')
            ? 'critical'
            : 'high',
          title: RULES.RG003.title,
          message: `Retry boundary (${site.library}, up to ${site.maxAttempts ?? '∞'} attempts) wraps mutating side-effect(s) [${labels}] without an Idempotency-Key.`,
          file: site.file,
          line: unkeyedMutations[0]!.line,
          column: site.column,
          functionName: site.functionName,
          amplificationFactor: site.maxAttempts,
          snippet: site.snippet,
          remediation: RULES.RG003.remediation,
        });
      }

      if (isSdk) continue;

      // RG004: Unjittered backoff
      const mayRetryMultipleTimes = site.maxAttempts === null || site.maxAttempts > 1;
      if (mayRetryMultipleTimes && !site.hasJitter) {
        const patch = buildJitterPatch(site);
        const backoffDesc =
          site.backoff === 'none' || site.backoff === 'unknown'
            ? 'unjittered / zero-delay retry timing'
            : site.backoff;
        pushFinding({
          ruleId: 'RG004',
          severity: 'high',
          title: RULES.RG004.title,
          message: `Retry policy "${site.library}" in ${site.functionName} uses ${backoffDesc} without randomized jitter, risking synchronized thundering-herd bursts.`,
          file: site.file,
          line: site.line,
          column: site.column,
          functionName: site.functionName,
          amplificationFactor: site.maxAttempts,
          snippet: site.snippet,
          remediation: RULES.RG004.remediation,
          ...(patch ? { patch } : {}),
        });
      }

      // RG005: Missing timeout in manual loop or unbounded exponential backoff
      if (site.kind === 'manual-loop' && !site.hasExplicitTimeout) {
        pushFinding({
          ruleId: 'RG005',
          severity: 'high',
          title: 'Missing per-attempt timeout inside manual retry loop',
          message: `Manual retry loop in "${site.functionName}" has no explicit timeout or AbortSignal.timeout, allowing a single hung socket to stall the entire worker.`,
          file: site.file,
          line: site.line,
          column: site.column,
          functionName: site.functionName,
          amplificationFactor: site.maxAttempts,
          snippet: site.snippet,
          remediation: RULES.RG005.remediation,
        });
      } else if (
        (site.backoff === 'exponential-no-jitter' || site.backoff === 'exponential-jitter') &&
        !site.hasMaxBackoffCap
      ) {
        pushFinding({
          ruleId: 'RG005',
          severity: 'medium',
          title: 'Exponential backoff lacks an explicit max delay cap',
          message: `Exponential backoff in "${site.functionName}" (${site.library}) does not specify a max delay cap (max_wait / maxTimeout / Math.min).`,
          file: site.file,
          line: site.line,
          column: site.column,
          functionName: site.functionName,
          amplificationFactor: site.maxAttempts,
          snippet: site.snippet,
          remediation: RULES.RG005.remediation,
        });
      }

      // RG006: Blind catch-all retry
      if (mayRetryMultipleTimes && site.catchesBroadly && !site.filtersNonRetryableErrors) {
        pushFinding({
          ruleId: 'RG006',
          severity: 'high',
          title: RULES.RG006.title,
          message: `Retry boundary "${site.library}" in ${site.functionName} retries broad exceptions without excluding 400/401/403/404/422 or deterministic programming errors.`,
          file: site.file,
          line: site.line,
          column: site.column,
          functionName: site.functionName,
          amplificationFactor: site.maxAttempts,
          snippet: site.snippet,
          remediation: RULES.RG006.remediation,
        });
      }

      // RG007: Custom 429 retry ignores Retry-After
      if (
        site.kind === 'manual-loop' &&
        /\b429\b|rate[_-]?limit/i.test(site.snippet) &&
        !site.respectsRetryAfter
      ) {
        pushFinding({
          ruleId: 'RG007',
          severity: 'medium',
          title: RULES.RG007.title,
          message: `Custom retry loop in "${site.functionName}" handles HTTP 429 / rate limits without reading Retry-After headers.`,
          file: site.file,
          line: site.line,
          column: site.column,
          functionName: site.functionName,
          snippet: site.snippet,
          remediation: RULES.RG007.remediation,
        });
      }

      // RG008: Unbounded or excessive retry budget
      if (site.maxAttempts === null) {
        pushFinding({
          ruleId: 'RG008',
          severity: 'critical',
          title: RULES.RG008.title,
          message: `Unbounded retry policy in "${site.functionName}" (${site.library}) has no maximum attempt or stop condition.`,
          file: site.file,
          line: site.line,
          column: site.column,
          functionName: site.functionName,
          amplificationFactor: null,
          snippet: site.snippet,
          remediation: RULES.RG008.remediation,
        });
      } else if (site.maxAttempts > 6) {
        pushFinding({
          ruleId: 'RG008',
          severity: 'high',
          title: 'Excessive retry attempt budget (> 6 attempts)',
          message: `Retry policy "${site.library}" in "${site.functionName}" allows ${site.maxAttempts} attempts per logical call${!site.explicitRetryConfig ? ' (library default when retries is omitted)' : ''}.`,
          file: site.file,
          line: site.line,
          column: site.column,
          functionName: site.functionName,
          amplificationFactor: site.maxAttempts,
          estimatedCostUsd: Number((site.maxAttempts * costPerCallUsd).toFixed(4)),
          snippet: site.snippet,
          remediation: RULES.RG008.remediation,
        });
      }

      // RG010: Streaming call wrapped in retry
      if (site.streamsInside.length > 0 && mayRetryMultipleTimes) {
        pushFinding({
          ruleId: 'RG010',
          severity: 'medium',
          title: RULES.RG010.title,
          message: `Streaming response inside retry policy "${site.library}" in "${site.functionName}" can duplicate partial chunks or double-bill tokens if a mid-stream drop triggers a retry.`,
          file: site.file,
          line: site.line,
          column: site.column,
          functionName: site.functionName,
          amplificationFactor: site.maxAttempts,
          snippet: site.snippet,
          remediation: RULES.RG010.remediation,
        });
      }
    }

    // 3. Evaluate stream span lifecycle bugs (RG009)
    for (const spanSite of ef.streamSpans) {
      if (spanSite.issueKind === 'safe') continue;

      const msg =
        spanSite.issueKind === 'premature-outer-finally'
          ? `Observability span (${spanSite.spanLibrary}) in "${spanSite.functionName}" is closed in a synchronous outer wrapper/context before the returned generator/stream yields chunks, causing 0ms spans and missed mid-stream exceptions.`
          : `Async generator "${spanSite.functionName}" closes its ${spanSite.spanLibrary} span outside an in-generator try/finally block; early break or mid-stream errors leak or misreport the span.`;

      pushFinding({
        ruleId: 'RG009',
        severity: 'high',
        title: RULES.RG009.title,
        message: msg,
        file: spanSite.file,
        line: spanSite.line,
        column: 1,
        functionName: spanSite.functionName,
        snippet: spanSite.snippet,
        remediation: RULES.RG009.remediation,
      });
    }
  }

  // Sort findings by severity desc, then file, then line
  findings.sort((a, b) => {
    const sevDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (sevDiff !== 0) return sevDiff;
    const fileCmp = a.file.localeCompare(b.file);
    if (fileCmp !== 0) return fileCmp;
    return a.line - b.line;
  });

  // Inventory & Summary stats
  const allRetrySites: RetrySite[] = extractedFiles.flatMap((ef) => ef.retrySites);
  const sdkInventory: SdkInventoryEntry[] = [];
  for (const s of allRetrySites) {
    if (s.kind !== 'sdk-client' && s.kind !== 'http-adapter') continue;
    const profile = SDK_PROFILES.find((p) => p.id === s.sdkProfileId);
    sdkInventory.push({
      file: s.file,
      line: s.line,
      library: s.library,
      functionName: s.functionName,
      defaultAttempts: profile?.defaultAttempts ?? s.maxAttempts ?? 1,
      configuredAttempts: s.maxAttempts,
      timeoutMs: s.perAttemptTimeoutMs,
    });
  }

  const bySeverity: Record<Severity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  };
  const byRule: Record<string, number> = {};
  let penalty = 0;

  for (const f of findings) {
    bySeverity[f.severity]++;
    byRule[f.ruleId] = (byRule[f.ruleId] ?? 0) + 1;
    penalty += SEVERITY_PENALTY[f.severity];
  }

  let maxEffectiveAttempts: number | null = 1;
  for (const s of allRetrySites) {
    if (s.maxAttempts === null) {
      maxEffectiveAttempts = null;
      break;
    }
    if (maxEffectiveAttempts !== null && s.maxAttempts > maxEffectiveAttempts) {
      maxEffectiveAttempts = s.maxAttempts;
    }
  }
  for (const c of graph.chains) {
    if (c.effectiveAttempts === null) {
      maxEffectiveAttempts = null;
      break;
    }
    if (maxEffectiveAttempts !== null && c.effectiveAttempts > maxEffectiveAttempts) {
      maxEffectiveAttempts = c.effectiveAttempts;
    }
  }
  if (allRetrySites.length === 0) maxEffectiveAttempts = 1;

  const resilienceScore = Math.max(0, 100 - penalty);

  const failOn = options.failOn ?? 'high';
  const thresholdRank = SEVERITY_RANK[failOn];
  const hasFailingFinding = findings.some(
    (f) => SEVERITY_RANK[f.severity] >= thresholdRank
  );
  const maxRaf = options.maxRaf;
  const exceedsMaxRaf =
    maxRaf !== undefined &&
    (maxEffectiveAttempts === null || maxEffectiveAttempts > maxRaf);

  let passed = !hasFailingFinding && !exceedsMaxRaf;
  let failReason: string | undefined;
  if (exceedsMaxRaf) {
    failReason = `Effective retry amplification (${maxEffectiveAttempts ?? 'unbounded'}x) exceeds --max-raf ${maxRaf}x`;
  } else if (hasFailingFinding) {
    failReason = `Found findings at or above severity "${failOn}"`;
  }

  return {
    tool: 'retryguard',
    version: '0.1.0',
    generatedAt: new Date().toISOString(),
    targetDir: resolvedTarget,
    summary: {
      filesScanned: extractedFiles.length,
      tsJsFiles,
      pythonFiles,
      retrySitesFound: allRetrySites.length,
      sdkClientsFound: sdkInventory.length,
      compoundChainsFound: graph.chains.length,
      maxEffectiveAttempts,
      totalFindings: findings.length,
      bySeverity,
      byRule,
      resilienceScore,
      passed,
      ...(failReason ? { failReason } : {}),
    },
    sdkInventory,
    chains: graph.chains,
    findings,
    patches,
  };
}

export function getRuleCatalog(): typeof RULES {
  return RULES;
}

export type { RuleId };
