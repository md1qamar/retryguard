import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { auditCodebase } from '../src/analyzer/auditor.js';

function auditInline(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-rules-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    return auditCodebase({ targetDir: dir });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('covers RG001 through RG010 true positives', () => {
  const report = auditInline({
    'kitchen_sink.ts': `
import OpenAI from 'openai';
import pRetry from 'p-retry';

const openai = new OpenAI();

export async function innerHelper() {
  return pRetry(async () => {
    return openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'hi' }],
    });
  }); // RG008 default 11 attempts, RG004 no randomize, RG006 broad, RG001 11x3=33
}

export async function outerCompound() {
  return pRetry(async () => {
    return innerHelper();
  }, { retries: 2, randomize: true, shouldRetry: () => false }); // RG002 nested
}

export async function manualLoopIssues(url: string) {
  while (true) { // RG008 unbounded
    try {
      const res = await fetch(url, { method: 'POST', body: '{}' }); // RG003 unkeyed POST, RG005 no timeout
      if (res.status === 429) { // RG007 ignores Retry-After
        await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, 1))); // RG004 no jitter, RG005 no max cap
        continue;
      }
      return res;
    } catch (err) {
      continue; // RG006 blind catch-all
    }
  }
}

export function brokenStreamSpan(tracer: any) {
  const span = tracer.startSpan('stream');
  try {
    return (async function* () {
      for await (const chunk of openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [],
        stream: true,
      })) {
        yield chunk;
      }
    })();
  } finally {
    span.end(); // RG009 premature outer finally
  }
}

export async function retriedStream() {
  return pRetry(async () => {
    return openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [],
      stream: true,
    }); // RG010 stream wrapped in retry
  }, { retries: 2, randomize: true, shouldRetry: () => true });
}
`,
  });

  const foundRules = new Set(report.findings.map((f) => f.ruleId));
  for (const rule of [
    'RG001',
    'RG002',
    'RG003',
    'RG004',
    'RG005',
    'RG006',
    'RG007',
    'RG008',
    'RG009',
    'RG010',
  ] as const) {
    assert.ok(foundRules.has(rule), `Expected rule ${rule} to fire; got [${[...foundRules].join(', ')}]`);
  }
});

test('triggers zero false positives on properly hardened TS and Python code', () => {
  const report = auditInline({
    'clean.ts': `
import OpenAI from 'openai';
import pRetry, { AbortError } from 'p-retry';

const openai = new OpenAI({ maxRetries: 0, timeout: 25_000 });

export async function safeCall(prompt: string, key: string) {
  return pRetry(async () => {
    const res = await fetch('https://example.local/v1/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': key },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ prompt }),
    });
    if (res.status >= 400 && res.status < 500 && res.status !== 429) {
      throw new AbortError('Non-retryable client error');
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

export async function* safeGeneratorSpan(tracer: any) {
  const span = tracer.startSpan('stream');
  try {
    for await (const item of [1, 2]) {
      yield item;
    }
  } finally {
    span.end();
  }
}
`,
    'clean.py': `
import backoff
from openai import OpenAI, RateLimitError, APITimeoutError
from tenacity import retry, stop_after_attempt, wait_exponential_jitter, retry_if_exception_type
import mlflow

client = OpenAI(max_retries=0, timeout=20.0)

@retry(
    stop=stop_after_attempt(3),
    wait=wait_exponential_jitter(initial=1, max=12),
    retry=retry_if_exception_type((RateLimitError, APITimeoutError)),
)
def safe_tenacity(prompt: str):
    return client.chat.completions.create(
        model="gpt-4o-mini",
        messages=[{"role": "user", "content": prompt}],
    )

@backoff.on_exception(backoff.expo, RateLimitError, max_tries=3, max_value=16)
def safe_backoff_default_jitter(prompt: str):
    return client.chat.completions.create(
        model="gpt-4o-mini",
        messages=[{"role": "user", "content": prompt}],
    )

def safe_stream_span(prompt: str):
    with mlflow.start_span(name="stream"):
        for chunk in client.chat.completions.create(
            model="gpt-4o-mini",
            messages=[{"role": "user", "content": prompt}],
            stream=True,
        ):
            yield chunk
`,
  });

  assert.equal(report.summary.passed, true, `Unexpected findings: ${JSON.stringify(report.findings, null, 2)}`);
  assert.equal(report.summary.totalFindings, 0);
  assert.equal(report.summary.resilienceScore, 100);
});

test('flags backoff jitter=None and in-generator missing finally for RG004 and RG009', () => {
  const report = auditInline({
    'edge.py': `
import backoff
from openai import OpenAI

client = OpenAI(max_retries=0)

@backoff.on_exception(backoff.expo, Exception, max_tries=3, jitter=None)
def call_unjittered():
    return client.chat.completions.create(model="gpt-4o-mini", messages=[])
`,
    'gen_leak.ts': `
export async function* leakyStream(tracer: any) {
  const span = tracer.startSpan('gen');
  for await (const x of [1, 2]) {
    yield x;
  }
  span.end();
}
`,
  });

  const rules = new Set(report.findings.map((f) => f.ruleId));
  assert.ok(rules.has('RG004'), 'expected RG004 for jitter=None');
  assert.ok(rules.has('RG006'), 'expected RG006 for broad Exception without giveup');
  assert.ok(rules.has('RG009'), 'expected RG009 for missing in-generator try/finally');
});
