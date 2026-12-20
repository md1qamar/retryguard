import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { auditCodebase } from '../src/analyzer/auditor.js';
import { previewOrApplyPatches } from '../src/analyzer/patcher.js';
import { runDemo } from '../src/demo.js';
import { renderAuditHtml } from '../src/reporters/html.js';
import { renderAuditMarkdown } from '../src/reporters/markdown.js';
import { renderAuditSarif } from '../src/reporters/sarif.js';
import { renderAuditTerminal } from '../src/reporters/terminal.js';
import { runChaosSimulation, runLiveHttpProbe } from '../src/sim/chaos-engine.js';

const CLI_PATH = path.resolve(process.cwd(), 'dist', 'cli.js');

test('applyPatches eliminates RG001 compound retry chains on disk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-patch-'));
  try {
    const tsFile = path.join(dir, 'service.ts');
    const pyFile = path.join(dir, 'agent.py');

    fs.writeFileSync(
      tsFile,
      `import OpenAI from 'openai';
import pRetry, { AbortError } from 'p-retry';

const client = new OpenAI({ apiKey: 'test-placeholder' });

export async function run(prompt: string) {
  return pRetry(
    () => client.chat.completions.create({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: prompt }] }),
    { retries: 2, shouldRetry: ({ error }) => !(error instanceof AbortError) }
  );
}
`,
      'utf8'
    );

    fs.writeFileSync(
      pyFile,
      `from openai import OpenAI, RateLimitError
from tenacity import retry, stop_after_attempt, wait_exponential_jitter, retry_if_exception_type

client = OpenAI()

@retry(
    stop=stop_after_attempt(3),
    wait=wait_exponential_jitter(initial=1, max=10),
    retry=retry_if_exception_type((RateLimitError,)),
)
def run_py(prompt: str):
    return client.chat.completions.create(model="gpt-4o-mini", messages=[{"role": "user", "content": prompt}])
`,
      'utf8'
    );

    const before = auditCodebase({ targetDir: dir });
    assert.equal(before.summary.compoundChainsFound, 2);
    assert.equal(before.summary.maxEffectiveAttempts, 9);
    assert.ok(before.patches.length >= 3);

    const applied = previewOrApplyPatches(dir, before.patches, true);
    assert.ok(applied.patchesApplied >= 3);
    assert.equal(applied.filesModified.length, 2);

    const after = auditCodebase({ targetDir: dir });
    assert.equal(after.summary.compoundChainsFound, 0);
    assert.equal(after.summary.maxEffectiveAttempts, 3);
    assert.equal(after.summary.passed, true);
    assert.equal(after.summary.totalFindings, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reporters emit valid Terminal, Markdown, SARIF v2.1.0, and HTML outputs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-rep-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'app.ts'),
      `import OpenAI from 'openai';
import pRetry from 'p-retry';
const c = new OpenAI();
export const go = () => pRetry(() => c.chat.completions.create({ model: 'x', messages: [] }), { retries: 2 });
`,
      'utf8'
    );

    const report = auditCodebase({ targetDir: dir });
    const term = renderAuditTerminal(report);
    const md = renderAuditMarkdown(report);
    const sarif = JSON.parse(renderAuditSarif(report)) as {
      version: string;
      runs: Array<{ results: Array<{ ruleId: string }> }>;
    };
    const html = renderAuditHtml(report);

    assert.match(term, /RetryGuard Audit Report/);
    assert.match(term, /RG001/);
    assert.match(md, /## RetryGuard Audit Summary/);
    assert.equal(sarif.version, '2.1.0');
    assert.ok((sarif.runs[0]?.results.length ?? 0) >= 1);
    assert.match(html, /<!doctype html>/i);
    assert.match(html, /Compound Retry Amplification Chains/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('chaos simulation and live loopback HTTP chaos probe verify amplification math', async () => {
  const sim = runChaosSimulation({
    outerAttempts: 4,
    innerAttempts: 3,
    concurrentWorkers: 12,
    costPerCallUsd: 0.01,
  });
  assert.equal(sim.scenarios.length, 5);
  assert.equal(sim.scenarios[0]?.vulnerable.httpRequests, 12);
  assert.equal(sim.scenarios[0]?.hardened.httpRequests, 4);
  assert.ok(sim.overallRequestReductionPercent > 50);

  const probe = await runLiveHttpProbe();
  assert.equal(probe.passed, true);
  assert.equal(probe.scenarios[0]?.vulnerableRequests, 9);
  assert.equal(probe.scenarios[0]?.hardenedRequests, 3);
  assert.equal(probe.scenarios[1]?.hardenedRequests, 1);
  assert.equal(probe.scenarios[2]?.duplicateIdempotencyCollisions, 1);
  assert.equal(probe.scenarios[3]?.hardenedStreamSpanState, 'closed-with-error');

  const demo = await runDemo();
  assert.equal(demo.vulnerableAudit.summary.passed, false);
  assert.equal(demo.hardenedAudit.summary.passed, true);
  assert.equal(demo.liveProbe.passed, true);
});

test('CLI commands exit with accurate status codes and emit JSON cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-cli-'));
  try {
    const file = path.join(dir, 'bad.py');
    fs.writeFileSync(
      file,
      `from openai import OpenAI
from tenacity import retry, stop_after_attempt
client = OpenAI()
@retry(stop=stop_after_attempt(3))
def ask():
    return client.chat.completions.create(model="gpt-4o-mini", messages=[])
`,
      'utf8'
    );

    let failedExit = 0;
    try {
      execFileSync(process.execPath, [CLI_PATH, 'audit', dir, '--max-raf', '4', '--format', 'json'], {
        encoding: 'utf8',
      });
    } catch (err) {
      const e = err as { status?: number; stdout?: string };
      failedExit = e.status ?? 0;
      const parsed = JSON.parse(e.stdout ?? '{}') as { summary?: { maxEffectiveAttempts?: number } };
      assert.equal(parsed.summary?.maxEffectiveAttempts, 9);
    }
    assert.equal(failedExit, 1);

    const rulesOut = execFileSync(process.execPath, [CLI_PATH, 'rules', '--format', 'json'], {
      encoding: 'utf8',
    });
    const rulesParsed = JSON.parse(rulesOut) as { rules: unknown[]; sdkDefaults: unknown[] };
    assert.equal(rulesParsed.rules.length, 10);
    assert.ok(rulesParsed.sdkDefaults.length >= 10);

    const probeOut = execFileSync(process.execPath, [CLI_PATH, 'probe', '--format', 'json'], {
      encoding: 'utf8',
    });
    const probeParsed = JSON.parse(probeOut) as { passed: boolean };
    assert.equal(probeParsed.passed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
