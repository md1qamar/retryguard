import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { auditCodebase } from './analyzer/auditor.js';
import { previewOrApplyPatches } from './analyzer/patcher.js';
import {
  renderAuditTerminal,
  renderProbeTerminal,
  renderSimulationTerminal,
} from './reporters/terminal.js';
import { runChaosSimulation, runLiveHttpProbe } from './sim/chaos-engine.js';
import type { AuditReport, ProbeReport, SimulationReport } from './types.js';

export interface DemoResult {
  vulnerableAudit: AuditReport;
  hardenedAudit: AuditReport;
  diffPreview: Array<{ file: string; diff: string }>;
  simulation: SimulationReport;
  liveProbe: ProbeReport;
}

const VULNERABLE_PY = `from openai import OpenAI
from tenacity import retry, stop_after_attempt, wait_exponential
import mlflow

client = OpenAI()

@retry(stop=stop_after_attempt(3), wait=wait_exponential(min=1, max=30))
def summarize_incident(prompt: str):
    return client.chat.completions.create(
        model="gpt-4o-mini",
        messages=[{"role": "user", "content": prompt}],
    )

def stream_with_broken_span(prompt: str):
    with mlflow.start_span(name="agent.stream") as span:
        def gen():
            for chunk in client.chat.completions.create(
                model="gpt-4o-mini",
                messages=[{"role": "user", "content": prompt}],
                stream=True,
            ):
                yield chunk
        return gen()
`;

const VULNERABLE_TS = `import OpenAI from 'openai';
import pRetry from 'p-retry';

const openai = new OpenAI();

export async function runAgentTask(prompt: string) {
  return pRetry(async () => {
    await fetch('https://api.example.local/v1/charges', {
      method: 'POST',
      body: JSON.stringify({ prompt }),
    });
    return openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: prompt }],
    });
  }, { retries: 2 });
}
`;

const HARDENED_PY = `from openai import OpenAI, RateLimitError, APITimeoutError
from tenacity import retry, stop_after_attempt, wait_exponential_jitter, retry_if_exception_type
import mlflow

client = OpenAI(max_retries=0, timeout=30.0)

@retry(
    stop=stop_after_attempt(3),
    wait=wait_exponential_jitter(initial=1, max=16),
    retry=retry_if_exception_type((RateLimitError, APITimeoutError)),
)
def summarize_incident(prompt: str):
    return client.chat.completions.create(
        model="gpt-4o-mini",
        messages=[{"role": "user", "content": prompt}],
    )

def stream_with_safe_span(prompt: str):
    with mlflow.start_span(name="agent.stream"):
        for chunk in client.chat.completions.create(
            model="gpt-4o-mini",
            messages=[{"role": "user", "content": prompt}],
            stream=True,
        ):
            yield chunk
`;

const HARDENED_TS = `import OpenAI from 'openai';
import pRetry, { AbortError } from 'p-retry';

const openai = new OpenAI({ maxRetries: 0, timeout: 30_000 });

export async function runAgentTask(prompt: string, idempotencyKey: string) {
  return pRetry(async () => {
    const chargeRes = await fetch('https://api.example.local/v1/charges', {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify({ prompt }),
      signal: AbortSignal.timeout(10_000),
    });
    if (chargeRes.status >= 400 && chargeRes.status < 500 && chargeRes.status !== 429) {
      throw new AbortError('Client error');
    }
    return openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: prompt }],
    });
  }, {
    retries: 2,
    randomize: true,
    maxTimeout: 8_000,
    shouldRetry: ({ error }) => !(error instanceof AbortError),
  });
}
`;

export async function runDemo(): Promise<DemoResult> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'retryguard-demo-'));
  const vulnDir = path.join(tmpRoot, 'vulnerable');
  const hardDir = path.join(tmpRoot, 'hardened');

  try {
    fs.mkdirSync(vulnDir, { recursive: true });
    fs.mkdirSync(hardDir, { recursive: true });

    fs.writeFileSync(path.join(vulnDir, 'agent_py.py'), VULNERABLE_PY, 'utf8');
    fs.writeFileSync(path.join(vulnDir, 'billing.ts'), VULNERABLE_TS, 'utf8');
    fs.writeFileSync(path.join(hardDir, 'agent_py.py'), HARDENED_PY, 'utf8');
    fs.writeFileSync(path.join(hardDir, 'billing.ts'), HARDENED_TS, 'utf8');

    const vulnerableAudit = auditCodebase({ targetDir: vulnDir, maxRaf: 4 });
    const hardenedAudit = auditCodebase({ targetDir: hardDir, maxRaf: 4 });
    const patchPreview = previewOrApplyPatches(vulnDir, vulnerableAudit.patches, false);
    const simulation = runChaosSimulation();
    const liveProbe = await runLiveHttpProbe();

    return {
      vulnerableAudit,
      hardenedAudit,
      diffPreview: patchPreview.diffs,
      simulation,
      liveProbe,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export function formatDemoTerminal(demo: DemoResult): string {
  const out: string[] = [];
  out.push('=================================================================');
  out.push('  RetryGuard Offline Demo: AST Audit + Auto-Patch + Live HTTP Probe');
  out.push('=================================================================');
  out.push('');
  out.push('1) VULNERABLE WORKSPACE AUDIT');
  out.push(renderAuditTerminal(demo.vulnerableAudit));
  out.push('');
  out.push('2) AUTO-GENERATED REMEDIATION DIFFS');
  for (const d of demo.diffPreview) {
    out.push(d.diff);
    out.push('');
  }
  out.push('3) HARDENED WORKSPACE AUDIT');
  out.push(renderAuditTerminal(demo.hardenedAudit));
  out.push('');
  out.push('4) LIVE LOOPBACK HTTP & SSE CHAOS PROBE');
  out.push(renderProbeTerminal(demo.liveProbe));
  out.push('');
  out.push('5) CHAOS AMPLIFICATION SIMULATION');
  out.push(renderSimulationTerminal(demo.simulation));
  return out.join('\n');
}
