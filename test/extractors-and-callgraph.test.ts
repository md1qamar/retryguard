import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { auditCodebase } from '../src/analyzer/auditor.js';

function withTempRepo(files: Record<string, string>, fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-test-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('detects cross-file TypeScript 3x2x3 = 18x compound retry chain', () => {
  withTempRepo(
    {
      'src/client.ts': `
import OpenAI from 'openai';
export const openai = new OpenAI();
`,
      'src/llm.ts': `
import pRetry, { AbortError } from 'p-retry';
import { openai } from './client.js';

export async function callModel(prompt: string) {
  return pRetry(async () => {
    return openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: prompt }],
    });
  }, {
    retries: 1,
    randomize: true,
    shouldRetry: ({ error }) => !(error instanceof AbortError),
  });
}
`,
      'src/orchestrator.ts': `
import pRetry, { AbortError } from 'p-retry';
import { callModel } from './llm.js';

export async function runPipeline(prompt: string) {
  return pRetry(() => callModel(prompt), {
    retries: 2,
    randomize: true,
    shouldRetry: ({ error }) => !(error instanceof AbortError),
  });
}
`,
    },
    (dir) => {
      const report = auditCodebase({ targetDir: dir });
      assert.equal(report.summary.tsJsFiles, 3);
      assert.equal(report.summary.maxEffectiveAttempts, 18);
      const rg001 = report.findings.find(
        (f) => f.ruleId === 'RG001' && f.functionName === 'runPipeline'
      );
      assert.ok(rg001, 'expected RG001 finding on runPipeline');
      assert.equal(rg001.amplificationFactor, 18);
      assert.ok(rg001.patch, 'expected auto-patch for OpenAI client');
      assert.match(rg001.patch.after, /maxRetries:\s*0/);
    }
  );
});

test('detects cross-file Python tenacity + Anthropic + HTTPAdapter chains', () => {
  withTempRepo(
    {
      'llm_client.py': `
from anthropic import AsyncAnthropic
from tenacity import retry, stop_after_attempt, wait_exponential

client = AsyncAnthropic()

@retry(stop=stop_after_attempt(3), wait=wait_exponential(min=1, max=10))
async def ask_claude(prompt: str):
    return await client.messages.create(
        model="claude-sonnet-4-5",
        max_tokens=256,
        messages=[{"role": "user", "content": prompt}],
    )
`,
      'worker.py': `
from tenacity import retry, stop_after_attempt, wait_exponential_jitter, retry_if_exception_type
from llm_client import ask_claude

@retry(
    stop=stop_after_attempt(4),
    wait=wait_exponential_jitter(initial=1, max=20),
    retry=retry_if_exception_type((TimeoutError,)),
)
async def process_job(prompt: str):
    return await ask_claude(prompt)
`,
      'http_session.py': `
import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry
from tenacity import retry, stop_after_attempt, wait_exponential_jitter, retry_if_exception_type

session = requests.Session()
session.mount("https://", HTTPAdapter(max_retries=Retry(total=3)))

@retry(
    stop=stop_after_attempt(3),
    wait=wait_exponential_jitter(initial=1, max=10),
    retry=retry_if_exception_type((ConnectionError,)),
)
def fetch_partner(url: str):
    return session.get(url, timeout=5)
`,
    },
    (dir) => {
      const report = auditCodebase({ targetDir: dir });
      assert.equal(report.summary.pythonFiles, 3);
      // process_job (4) -> ask_claude (3) -> Anthropic (3) = 36x
      assert.equal(report.summary.maxEffectiveAttempts, 36);
      const sessionChain = report.chains.find((c) => c.rootFunction === 'fetch_partner');
      assert.ok(sessionChain, 'expected fetch_partner chain');
      assert.equal(sessionChain.effectiveAttempts, 12); // 3 * (3+1)
    }
  );
});

test('detects timeout inversion when outer AbortSignal expires before inner retries', () => {
  withTempRepo(
    {
      'timeout_inversion.ts': `
import OpenAI from 'openai';
import pRetry, { AbortError } from 'p-retry';

const client = new OpenAI({ timeout: 30_000 });

export async function runWithTightDeadline(prompt: string) {
  const signal = AbortSignal.timeout(5_000);
  return pRetry(async () => {
    return client.chat.completions.create(
      { model: 'gpt-4o-mini', messages: [{ role: 'user', content: prompt }] },
      { signal }
    );
  }, {
    retries: 2,
    randomize: true,
    shouldRetry: ({ error }) => !(error instanceof AbortError),
  });
}
`,
    },
    (dir) => {
      const report = auditCodebase({ targetDir: dir });
      const inversion = report.findings.find(
        (f) => f.ruleId === 'RG005' && /Timeout inversion/i.test(f.title)
      );
      assert.ok(inversion, 'expected timeout inversion RG005 finding');
      assert.equal(report.summary.maxEffectiveAttempts, 9);
    }
  );
});

test('detects recursive cycle inside retry wrapper as RG002', () => {
  withTempRepo(
    {
      'recursive.ts': `
import pRetry from 'p-retry';

export async function pollNode(depth: number): Promise<string> {
  return pRetry(async () => {
    if (depth > 0) return pollNode(depth - 1);
    return 'done';
  }, { retries: 2, randomize: true, shouldRetry: () => true });
}
`,
    },
    (dir) => {
      const report = auditCodebase({ targetDir: dir });
      const rg002 = report.findings.find((f) => f.ruleId === 'RG002');
      assert.ok(rg002, 'expected RG002 cycle finding');
    }
  );
});
