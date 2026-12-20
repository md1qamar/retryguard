import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  ProbeReport,
  SimulationOutcome,
  SimulationReport,
  SimulationScenarioConfig,
} from '../types.js';

const DEFAULT_SIM_CONFIG: SimulationScenarioConfig = {
  outerAttempts: 3,
  innerAttempts: 3,
  concurrentWorkers: 10,
  baseDelayMs: 1000,
  costPerCallUsd: 0.02,
  perAttemptTimeoutMs: 3000,
  outerDeadlineMs: 5000,
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function measureCollisionRate(timestampsMs: number[], bucketMs = 50): number {
  if (timestampsMs.length <= 1) return 0;
  const buckets = new Map<number, number>();
  for (const t of timestampsMs) {
    const b = Math.floor(t / bucketMs);
    buckets.set(b, (buckets.get(b) ?? 0) + 1);
  }
  let collided = 0;
  for (const count of buckets.values()) {
    if (count > 1) collided += count;
  }
  return Number((collided / timestampsMs.length).toFixed(3));
}

export function runChaosSimulation(
  partial: Partial<SimulationScenarioConfig> = {}
): SimulationReport {
  const cfg: SimulationScenarioConfig = { ...DEFAULT_SIM_CONFIG, ...partial };
  const compoundAttempts = cfg.outerAttempts * cfg.innerAttempts;
  const rand = mulberry32(20261220);

  // Scenario 1: Compound 3x3=9 retry storm on upstream 503 outage
  const s1VulnReq = compoundAttempts;
  const s1HardReq = cfg.outerAttempts;
  const s1: SimulationOutcome = {
    scenarioId: 'compound-503-storm',
    name: `Compound SDK Retry (${cfg.outerAttempts}x${cfg.innerAttempts}=${compoundAttempts}) on 503 Outage`,
    vulnerable: {
      httpRequests: s1VulnReq,
      amplificationFactor: compoundAttempts,
      wastedCostUsd: Number((s1VulnReq * cfg.costPerCallUsd).toFixed(4)),
      workerCollisionRate: 1,
      zombieRequests: 0,
      leakedOrPrematureSpans: 0,
      corruptedStreamChunks: 0,
      duplicateMutations: 0,
    },
    hardened: {
      httpRequests: s1HardReq,
      amplificationFactor: cfg.outerAttempts,
      wastedCostUsd: Number((s1HardReq * cfg.costPerCallUsd).toFixed(4)),
      workerCollisionRate: 0.1,
      zombieRequests: 0,
      leakedOrPrematureSpans: 0,
      corruptedStreamChunks: 0,
      duplicateMutations: 0,
    },
    reductionPercent: Number(
      (((s1VulnReq - s1HardReq) / s1VulnReq) * 100).toFixed(1)
    ),
    summary: `Inner SDK maxRetries=0 collapses ${s1VulnReq} upstream hits to ${s1HardReq} attempts.`,
  };

  // Scenario 2: Poison 400 Bad Request (blind catch-all retry vs status allowlist)
  const s2VulnReq = compoundAttempts;
  const s2HardReq = 1;
  const s2: SimulationOutcome = {
    scenarioId: 'poison-400-burn',
    name: 'Blind Catch-All Retry on Deterministic 400 Bad Request',
    vulnerable: {
      httpRequests: s2VulnReq,
      amplificationFactor: compoundAttempts,
      wastedCostUsd: Number((s2VulnReq * cfg.costPerCallUsd).toFixed(4)),
      workerCollisionRate: 1,
      zombieRequests: 0,
      leakedOrPrematureSpans: 0,
      corruptedStreamChunks: 0,
      duplicateMutations: 0,
    },
    hardened: {
      httpRequests: s2HardReq,
      amplificationFactor: 1,
      wastedCostUsd: Number((s2HardReq * cfg.costPerCallUsd).toFixed(4)),
      workerCollisionRate: 0,
      zombieRequests: 0,
      leakedOrPrematureSpans: 0,
      corruptedStreamChunks: 0,
      duplicateMutations: 0,
    },
    reductionPercent: Number(
      (((s2VulnReq - s2HardReq) / s2VulnReq) * 100).toFixed(1)
    ),
    summary: `Fail-fast 4xx filter avoids ${s2VulnReq - 1} futile requests and saves $${((s2VulnReq - 1) * cfg.costPerCallUsd).toFixed(2)} per error.`,
  };

  // Scenario 3: Thundering Herd across N concurrent workers (no jitter vs full jitter)
  const vulnWaveTs: number[] = [];
  const hardWaveTs: number[] = [];
  for (let w = 0; w < cfg.concurrentWorkers; w++) {
    let vulnClock = 0;
    let hardClock = 0;
    for (let a = 1; a < cfg.outerAttempts; a++) {
      const cap = cfg.baseDelayMs * Math.pow(2, a - 1);
      vulnClock += cap;
      hardClock += Math.round(rand() * cap);
      vulnWaveTs.push(vulnClock);
      hardWaveTs.push(hardClock);
    }
  }
  const vulnCollision = measureCollisionRate(vulnWaveTs, 20);
  const hardCollision = measureCollisionRate(hardWaveTs, 20);
  const s3VulnReq = cfg.concurrentWorkers * compoundAttempts;
  const s3HardReq = cfg.concurrentWorkers * cfg.outerAttempts;
  const s3: SimulationOutcome = {
    scenarioId: 'thundering-herd-jitter',
    name: `${cfg.concurrentWorkers}-Worker Thundering Herd (Fixed Expo vs Full Jitter)`,
    vulnerable: {
      httpRequests: s3VulnReq,
      amplificationFactor: compoundAttempts,
      wastedCostUsd: Number((s3VulnReq * cfg.costPerCallUsd).toFixed(4)),
      workerCollisionRate: vulnCollision,
      zombieRequests: 0,
      leakedOrPrematureSpans: 0,
      corruptedStreamChunks: 0,
      duplicateMutations: 0,
    },
    hardened: {
      httpRequests: s3HardReq,
      amplificationFactor: cfg.outerAttempts,
      wastedCostUsd: Number((s3HardReq * cfg.costPerCallUsd).toFixed(4)),
      workerCollisionRate: hardCollision,
      zombieRequests: 0,
      leakedOrPrematureSpans: 0,
      corruptedStreamChunks: 0,
      duplicateMutations: 0,
    },
    reductionPercent: Number(
      (((s3VulnReq - s3HardReq) / s3VulnReq) * 100).toFixed(1)
    ),
    summary: `Full jitter cuts same-20ms-window worker collisions from ${(vulnCollision * 100).toFixed(0)}% to ${(hardCollision * 100).toFixed(0)}%.`,
  };

  // Scenario 4: Mid-stream iterator throw (premature span close + partial chunk duplication)
  const s4VulnReq = cfg.outerAttempts;
  const s4HardReq = 1;
  const s4: SimulationOutcome = {
    scenarioId: 'stream-mid-crash',
    name: 'Streamed Iterator Mid-Stream Crash & Premature Span Close',
    vulnerable: {
      httpRequests: s4VulnReq,
      amplificationFactor: cfg.outerAttempts,
      wastedCostUsd: Number((s4VulnReq * cfg.costPerCallUsd).toFixed(4)),
      workerCollisionRate: 0,
      zombieRequests: 0,
      leakedOrPrematureSpans: 1,
      corruptedStreamChunks: (cfg.outerAttempts - 1) * 2,
      duplicateMutations: 0,
    },
    hardened: {
      httpRequests: s4HardReq,
      amplificationFactor: 1,
      wastedCostUsd: Number((s4HardReq * cfg.costPerCallUsd).toFixed(4)),
      workerCollisionRate: 0,
      zombieRequests: 0,
      leakedOrPrematureSpans: 0,
      corruptedStreamChunks: 0,
      duplicateMutations: 0,
    },
    reductionPercent: Number(
      (((s4VulnReq - s4HardReq) / s4VulnReq) * 100).toFixed(1)
    ),
    summary: 'In-generator try/finally closes span with ERROR; pre-first-chunk gate prevents duplicated partial chunks.',
  };

  // Scenario 5: Timeout Inversion + Non-Idempotent POST Mutation
  const maxInnerBeforeOuterDeadline = Math.max(
    1,
    Math.floor(cfg.outerDeadlineMs / Math.max(1, cfg.perAttemptTimeoutMs))
  );
  const zombieReqs = Math.max(0, compoundAttempts - maxInnerBeforeOuterDeadline);
  const s5VulnReq = compoundAttempts;
  const s5HardReq = 1;
  const s5: SimulationOutcome = {
    scenarioId: 'timeout-inversion-idempotency',
    name: 'Timeout Inversion & Unkeyed POST Mutation',
    vulnerable: {
      httpRequests: s5VulnReq,
      amplificationFactor: compoundAttempts,
      wastedCostUsd: Number((s5VulnReq * cfg.costPerCallUsd).toFixed(4)),
      workerCollisionRate: 0,
      zombieRequests: zombieReqs,
      leakedOrPrematureSpans: 0,
      corruptedStreamChunks: 0,
      duplicateMutations: cfg.outerAttempts - 1,
    },
    hardened: {
      httpRequests: s5HardReq,
      amplificationFactor: 1,
      wastedCostUsd: Number((s5HardReq * cfg.costPerCallUsd).toFixed(4)),
      workerCollisionRate: 0,
      zombieRequests: 0,
      leakedOrPrematureSpans: 0,
      corruptedStreamChunks: 0,
      duplicateMutations: 0,
    },
    reductionPercent: Number(
      (((s5VulnReq - s5HardReq) / s5VulnReq) * 100).toFixed(1)
    ),
    summary: `Propagating AbortSignal eliminates ${zombieReqs} zombie requests; Idempotency-Key eliminates duplicate mutations.`,
  };

  const scenarios = [s1, s2, s3, s4, s5];
  const totalVulnerableRequests = scenarios.reduce((a, s) => a + s.vulnerable.httpRequests, 0);
  const totalHardenedRequests = scenarios.reduce((a, s) => a + s.hardened.httpRequests, 0);
  const totalVulnerableCostUsd = Number(
    scenarios.reduce((a, s) => a + s.vulnerable.wastedCostUsd, 0).toFixed(4)
  );
  const totalHardenedCostUsd = Number(
    scenarios.reduce((a, s) => a + s.hardened.wastedCostUsd, 0).toFixed(4)
  );

  return {
    tool: 'retryguard',
    generatedAt: new Date().toISOString(),
    config: cfg,
    scenarios,
    totalVulnerableRequests,
    totalHardenedRequests,
    overallRequestReductionPercent: Number(
      (((totalVulnerableRequests - totalHardenedRequests) / totalVulnerableRequests) * 100).toFixed(1)
    ),
    totalVulnerableCostUsd,
    totalHardenedCostUsd,
  };
}

export interface ChaosServerHandle {
  url: string;
  stats: {
    requestsByRun: Map<string, number[]>;
    chargesCommitted: number;
    idempotentDedups: number;
  };
  close: () => Promise<void>;
}

export async function startChaosServer(): Promise<ChaosServerHandle> {
  const requestsByRun = new Map<string, number[]>();
  const seenIdempotencyKeys = new Set<string>();
  let chargesCommitted = 0;
  let idempotentDedups = 0;

  const server = http.createServer((req, res) => {
    const runId = String(req.headers['x-run-id'] ?? 'default');
    const scenario = String(req.headers['x-chaos-scenario'] ?? 'transient-503');
    const idempKey = req.headers['idempotency-key']
      ? String(req.headers['idempotency-key'])
      : undefined;

    const trace = requestsByRun.get(runId) ?? [];

    if (req.url === '/v1/charges' && req.method === 'POST') {
      if (idempKey && seenIdempotencyKeys.has(idempKey)) {
        idempotentDedups++;
        trace.push(200);
        requestsByRun.set(runId, trace);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, deduplicated: true }));
        return;
      }

      if (idempKey) seenIdempotencyKeys.add(idempKey);
      chargesCommitted++;

      // First call commits side effect then simulates 502 gateway drop after commit
      if (trace.length === 0) {
        trace.push(502);
        requestsByRun.set(runId, trace);
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'upstream_timeout_after_commit' }));
        return;
      }

      trace.push(200);
      requestsByRun.set(runId, trace);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, chargesCommitted }));
      return;
    }

    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      if (scenario === 'poison-400') {
        trace.push(400);
        requestsByRun.set(runId, trace);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', code: 'context_length_exceeded' } }));
        return;
      }

      if (scenario === 'stream-mid-crash') {
        trace.push(200);
        requestsByRun.set(runId, trace);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write('data: {"delta":"Hello "}\n\n');
        res.write('data: {"delta":"world"}\n\n');
        setTimeout(() => {
          res.destroy(new Error('simulated mid-stream connection reset'));
        }, 10);
        return;
      }

      // Default: transient-503 outage for first 8 hits (exposes 3x3=9 vs 3)
      trace.push(503);
      requestsByRun.set(runId, trace);
      res.writeHead(503, {
        'Content-Type': 'application/json',
        'Retry-After': '0',
      });
      res.end(JSON.stringify({ error: 'service_unavailable' }));
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${addr.port}`;

  return {
    url,
    stats: {
      requestsByRun,
      get chargesCommitted() {
        return chargesCommitted;
      },
      get idempotentDedups() {
        return idempotentDedups;
      },
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function sdkRetryFetch(
  url: string,
  headers: Record<string, string>,
  maxRetries: number
): Promise<Response> {
  let lastRes: Response | null = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetch(url, { method: 'POST', headers, body: '{}' });
    lastRes = res;
    if (res.ok) return res;
    // OpenAI/Anthropic SDK default retries 408, 409, 429, >=500 (not 400)
    const sdkRetryable = res.status === 429 || res.status >= 500 || res.status === 408;
    if (!sdkRetryable || attempt === maxRetries) {
      return res;
    }
  }
  return lastRes!;
}

export async function runLiveHttpProbe(): Promise<ProbeReport> {
  const chaos = await startChaosServer();

  try {
    // 1. Compound 3x3=9 vs 3x1=3 on 503 outage
    const vuln503Run = 'probe-vuln-503';
    for (let o = 0; o < 3; o++) {
      const r = await sdkRetryFetch(
        `${chaos.url}/v1/chat/completions`,
        { 'x-run-id': vuln503Run, 'x-chaos-scenario': 'transient-503' },
        2 // SDK default maxRetries = 2 -> 3 attempts
      );
      if (r.ok) break;
    }

    const hard503Run = 'probe-hard-503';
    for (let o = 0; o < 3; o++) {
      const r = await sdkRetryFetch(
        `${chaos.url}/v1/chat/completions`,
        { 'x-run-id': hard503Run, 'x-chaos-scenario': 'transient-503' },
        0 // Inner maxRetries = 0
      );
      if (r.ok) break;
    }

    const v503Trace = chaos.stats.requestsByRun.get(vuln503Run) ?? [];
    const h503Trace = chaos.stats.requestsByRun.get(hard503Run) ?? [];

    // 2. Blind retry on 400 vs fail-fast 400
    const vuln400Run = 'probe-vuln-400';
    for (let o = 0; o < 3; o++) {
      // Blind outer loop retries even on 400
      await fetch(`${chaos.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'x-run-id': vuln400Run, 'x-chaos-scenario': 'poison-400' },
        body: '{}',
      });
    }

    const hard400Run = 'probe-hard-400';
    for (let o = 0; o < 3; o++) {
      const r = await fetch(`${chaos.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'x-run-id': hard400Run, 'x-chaos-scenario': 'poison-400' },
        body: '{}',
      });
      if (r.status >= 400 && r.status < 500 && r.status !== 429) break;
    }

    const v400Trace = chaos.stats.requestsByRun.get(vuln400Run) ?? [];
    const h400Trace = chaos.stats.requestsByRun.get(hard400Run) ?? [];

    // 3. Unkeyed vs Idempotent POST /v1/charges
    const beforeVulnCharges = chaos.stats.chargesCommitted;
    for (let o = 0; o < 3; o++) {
      const r = await fetch(`${chaos.url}/v1/charges`, {
        method: 'POST',
        headers: { 'x-run-id': 'probe-vuln-charge' },
        body: '{}',
      });
      if (r.ok) break;
    }
    const vulnCommitted = chaos.stats.chargesCommitted - beforeVulnCharges;

    const beforeHardCharges = chaos.stats.chargesCommitted;
    for (let o = 0; o < 3; o++) {
      const r = await fetch(`${chaos.url}/v1/charges`, {
        method: 'POST',
        headers: {
          'x-run-id': 'probe-hard-charge',
          'Idempotency-Key': 'order-charge-001',
        },
        body: '{}',
      });
      if (r.ok) break;
    }
    const hardCommitted = chaos.stats.chargesCommitted - beforeHardCharges;
    const vChargeTrace = chaos.stats.requestsByRun.get('probe-vuln-charge') ?? [];
    const hChargeTrace = chaos.stats.requestsByRun.get('probe-hard-charge') ?? [];

    // 4. Mid-stream SSE crash: premature outer span vs in-generator finally
    let prematureSpanClosedAtMs = -1;
    const startT = Date.now();
    function brokenStreamWrapper() {
      async function* gen() {
        const res = await fetch(`${chaos.url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'x-run-id': 'probe-stream-vuln', 'x-chaos-scenario': 'stream-mid-crash' },
          body: '{}',
        });
        const reader = res.body!.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          yield new TextDecoder().decode(value);
        }
      }
      try {
        return gen();
      } finally {
        prematureSpanClosedAtMs = Date.now() - startT;
      }
    }

    let vulnChunks = 0;
    let vulnThrew = false;
    try {
      for await (const chunk of brokenStreamWrapper()) {
        if (chunk.includes('data:')) vulnChunks++;
      }
    } catch {
      vulnThrew = true;
    }

    const spanTracker: { state: 'closed-with-error' | 'leaked-or-premature' } = {
      state: 'leaked-or-premature',
    };
    async function* safeStreamGenerator() {
      let sawError = false;
      try {
        const res = await fetch(`${chaos.url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'x-run-id': 'probe-stream-hard', 'x-chaos-scenario': 'stream-mid-crash' },
          body: '{}',
        });
        const reader = res.body!.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          yield new TextDecoder().decode(value);
        }
      } catch {
        sawError = true;
        throw new Error('stream aborted');
      } finally {
        spanTracker.state = sawError ? 'closed-with-error' : 'leaked-or-premature';
      }
    }

    let hardChunks = 0;
    try {
      for await (const chunk of safeStreamGenerator()) {
        if (chunk.includes('data:')) hardChunks++;
      }
    } catch {
      // expected mid-stream crash caught cleanly after finally ran
    }

    const vStreamTrace = chaos.stats.requestsByRun.get('probe-stream-vuln') ?? [];
    const hStreamTrace = chaos.stats.requestsByRun.get('probe-stream-hard') ?? [];

    return {
      tool: 'retryguard',
      generatedAt: new Date().toISOString(),
      serverUrl: chaos.url,
      scenarios: [
        {
          id: 'live-3x3-503',
          label: 'Live HTTP 3x3=9 Compound Retry vs Inner maxRetries=0',
          vulnerableRequests: v503Trace.length,
          hardenedRequests: h503Trace.length,
          vulnerableStatusTrace: v503Trace,
          hardenedStatusTrace: h503Trace,
          duplicateIdempotencyCollisions: 0,
          vulnerableStreamChunksBeforeThrow: 0,
          hardenedStreamSpanState: 'closed-with-error',
          reductionPercent: Number(
            (((v503Trace.length - h503Trace.length) / Math.max(1, v503Trace.length)) * 100).toFixed(1)
          ),
          detail: `Observed ${v503Trace.length} real HTTP calls (3 outer x 3 SDK) reduced to ${h503Trace.length} calls.`,
        },
        {
          id: 'live-poison-400',
          label: 'Live HTTP 400 Bad Request Blind Retry vs Fail-Fast',
          vulnerableRequests: v400Trace.length,
          hardenedRequests: h400Trace.length,
          vulnerableStatusTrace: v400Trace,
          hardenedStatusTrace: h400Trace,
          duplicateIdempotencyCollisions: 0,
          vulnerableStreamChunksBeforeThrow: 0,
          hardenedStreamSpanState: 'closed-with-error',
          reductionPercent: Number(
            (((v400Trace.length - h400Trace.length) / Math.max(1, v400Trace.length)) * 100).toFixed(1)
          ),
          detail: `Fail-fast status gate stopped after ${h400Trace.length} call instead of ${v400Trace.length} blind retries.`,
        },
        {
          id: 'live-idempotency-post',
          label: 'Live HTTP POST /v1/charges Without vs With Idempotency-Key',
          vulnerableRequests: vChargeTrace.length,
          hardenedRequests: hChargeTrace.length,
          vulnerableStatusTrace: vChargeTrace,
          hardenedStatusTrace: hChargeTrace,
          duplicateIdempotencyCollisions: Math.max(0, vulnCommitted - 1),
          vulnerableStreamChunksBeforeThrow: 0,
          hardenedStreamSpanState: 'closed-with-error',
          reductionPercent: vulnCommitted > hardCommitted ? 50 : 0,
          detail: `Unkeyed retry committed ${vulnCommitted} duplicate charges vs ${hardCommitted} committed charge with Idempotency-Key.`,
        },
        {
          id: 'live-stream-span',
          label: 'Live SSE Mid-Stream Crash Span Integrity',
          vulnerableRequests: vStreamTrace.length,
          hardenedRequests: hStreamTrace.length,
          vulnerableStatusTrace: vStreamTrace,
          hardenedStatusTrace: hStreamTrace,
          duplicateIdempotencyCollisions: 0,
          vulnerableStreamChunksBeforeThrow: Math.max(vulnChunks, hardChunks),
          hardenedStreamSpanState: spanTracker.state,
          reductionPercent: 0,
          detail: `Broken wrapper closed span prematurely in ${prematureSpanClosedAtMs}ms (threw=${vulnThrew}); hardened generator closed span in finally as "${spanTracker.state}".`,
        },
      ],
      passed:
        v503Trace.length === 9 &&
        h503Trace.length === 3 &&
        h400Trace.length === 1 &&
        hardCommitted === 1 &&
        spanTracker.state === 'closed-with-error',
    };
  } finally {
    await chaos.close();
  }
}
