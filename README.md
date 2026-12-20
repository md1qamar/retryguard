<div align="center">

<img src="./assets/hero.svg" width="100%" alt="RetryGuard — 3 Retries x 3 SDK Retries = 9 Hidden Requests" />

<br />

[![CI](https://img.shields.io/github/actions/workflow/status/md1qamar/retryguard/ci.yml?branch=main&style=for-the-badge&logo=githubactions&logoColor=white&label=CI)](https://github.com/md1qamar/retryguard/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/LICENSE-MIT-0B1220?style=for-the-badge&labelColor=1E293B&color=38BDF8)](./LICENSE)
[![Zero Paid APIs](https://img.shields.io/badge/PAID%20APIS-ZERO%20%28100%25%20LOCAL%29-0B1220?style=for-the-badge&labelColor=065F46&color=10B981)](#why-retryguard)
[![TypeScript + Python](https://img.shields.io/badge/LANGUAGES-TS%20%2B%20JS%20%2B%20PYTHON-0B1220?style=for-the-badge&logo=typescript&logoColor=white&labelColor=1E293B&color=3178C6)](#architecture)
[![Node](https://img.shields.io/badge/NODE-%3E%3D20-0B1220?style=for-the-badge&logo=nodedotjs&logoColor=white&labelColor=1E293B&color=339933)](#quick-start)

**Zero-LLM retry-amplification, idempotency, and stream-span resilience auditor for TypeScript, JavaScript, and Python codebases.**

[Why RetryGuard?](#why-retryguard) · [Quick Start](#quick-start) · [Live Chaos Probe](#verified-live-probe--chaos-simulation-output) · [Rules (RG001–RG010)](#rules-rg001--rg010) · [Architecture](#architecture) · [CI Integration](#ci-integration-github-actions--sarif)

</div>

---

## Why RetryGuard?

Modern AI and HTTP SDKs **retry silently by default**:

- `OpenAI()` / `AsyncOpenAI()` and `Anthropic()` / `AsyncAnthropic()` (both JS/TS and Python) default to `max_retries = 2` (**3 attempts** per call, with a 600s default timeout).
- `got`, `ky`, `@aws-sdk/*`, and `boto3` also default to **3 attempts**.
- `p-retry` and `async-retry` default to `retries = 10` (**11 attempts**) when `retries` is omitted.

When you or a coding agent wrap one of those clients in `@retry(stop=stop_after_attempt(3))`, `pRetry(..., { retries: 2 })`, or a helper function with its own retry loop, **3 attempts silently become 9 (or 18, or 36)**—exploding your token bill, triggering synchronized thundering-herd storms, duplicating unkeyed `POST` mutations, and outliving outer `AbortSignal` deadlines as orphaned background requests.

RetryGuard catches these failure modes **100% locally with zero paid API keys**, builds cross-file call-graph amplification chains, verifies stream observability span lifecycles (`MLflow` / `OpenTelemetry`), generates safe unified-diff auto-patches (`maxRetries: 0` / `max_retries=0`), and proves the math against a built-in loopback HTTP & SSE fault-injection server.

---

## Quick Start

```bash
git clone https://github.com/md1qamar/retryguard.git
cd retryguard
npm install
npm run build

# Run the self-contained offline demo (AST audit + auto-patch + live local HTTP/SSE probe)
node dist/cli.js demo

# Audit any TypeScript, JavaScript, or Python repository and enforce a 4x ceiling
node dist/cli.js audit /path/to/repo --max-raf 4 --fail-on high

# Preview or apply safe deterministic fixes (e.g. maxRetries: 0 / max_retries=0 / randomize: true)
node dist/cli.js fix /path/to/repo
node dist/cli.js fix /path/to/repo --apply
```

---

## Verified Live Probe & Chaos Simulation Output

<div align="center">
  <img src="./assets/chaos-probe.svg" width="100%" alt="RetryGuard Live Loopback HTTP and SSE Chaos Probe Benchmarks" />
</div>

Running `node dist/cli.js probe` spins up an ephemeral loopback `127.0.0.1` HTTP & SSE fault-injection server and executes real `fetch` calls comparing vulnerable vs hardened retry stacks:

<details>
<summary><b>View raw verified output from <code>node dist/cli.js probe</code> and <code>node dist/cli.js sim</code></b></summary>

```text
=== RetryGuard Live Local HTTP Chaos Probe ===
Probe Verdict   : VERIFIED

[live-3x3-503] Live HTTP 3x3=9 Compound Retry vs Inner maxRetries=0
  Vulnerable : requests=9 statuses=[503, 503, 503, 503, 503, 503, 503, 503, 503] dupMutations=0
  Hardened   : requests=3 statuses=[503, 503, 503] spanState=closed-with-error
  Result     : Observed 9 real HTTP calls (3 outer x 3 SDK) reduced to 3 calls.
[live-poison-400] Live HTTP 400 Bad Request Blind Retry vs Fail-Fast
  Vulnerable : requests=3 statuses=[400, 400, 400] dupMutations=0
  Hardened   : requests=1 statuses=[400] spanState=closed-with-error
  Result     : Fail-fast status gate stopped after 1 call instead of 3 blind retries.
[live-idempotency-post] Live HTTP POST /v1/charges Without vs With Idempotency-Key
  Vulnerable : requests=2 statuses=[502, 200] dupMutations=1
  Hardened   : requests=2 statuses=[502, 200] spanState=closed-with-error
  Result     : Unkeyed retry committed 2 duplicate charges vs 1 committed charge with Idempotency-Key.
[live-stream-span] Live SSE Mid-Stream Crash Span Integrity
  Vulnerable : requests=1 statuses=[200] dupMutations=0
  Hardened   : requests=1 statuses=[200] spanState=closed-with-error
  Result     : Broken wrapper closed span prematurely in 0ms (threw=true); hardened generator closed span in finally as "closed-with-error".
```

```text
=== RetryGuard Chaos Simulation ===
Profile : outer=3 x inner=3 (9x) | workers=10 | cost=$0.020/call
Totals  : 120 vuln requests ($2.40) -> 36 hardened requests ($0.72) | 70% reduction

[compound-503-storm] Compound SDK Retry (3x3=9) on 503 Outage
  Impact     : 66.7% fewer requests — Inner SDK maxRetries=0 collapses 9 upstream hits to 3 attempts.
[poison-400-burn] Blind Catch-All Retry on Deterministic 400 Bad Request
  Impact     : 88.9% fewer requests — Fail-fast 4xx filter avoids 8 futile requests and saves $0.16 per error.
[thundering-herd-jitter] 10-Worker Thundering Herd (Fixed Expo vs Full Jitter)
  Impact     : 66.7% fewer requests — Full jitter cuts same-20ms-window worker collisions from 100% to 10%.
[stream-mid-crash] Streamed Iterator Mid-Stream Crash & Premature Span Close
  Impact     : 66.7% fewer requests — In-generator try/finally closes span with ERROR; pre-first-chunk gate prevents duplicated partial chunks.
[timeout-inversion-idempotency] Timeout Inversion & Unkeyed POST Mutation
  Impact     : 88.9% fewer requests — Propagating AbortSignal eliminates 8 zombie requests; Idempotency-Key eliminates duplicate mutations.
```

</details>

---

## Rules (`RG001` – `RG010`)

| Rule | Severity | What It Detects |
| --- | --- | --- |
| `RG001` | Critical | Compound SDK retry multiplication (`3x3=9+`) across `tenacity`/`backoff`/`p-retry`/loops and `OpenAI`, `Anthropic`, `got`, `ky`, `aws-sdk`, `boto3`, `HTTPAdapter`, `axios-retry` |
| `RG002` | Critical | Transitive nested retry chains across functions (`outer -> helper -> inner`) and recursive retry cycles |
| `RG003` | High / Critical | Mutating `POST`/`PUT`/`PATCH`/`DELETE`, payment, DB write, email, or exec calls inside retries without `Idempotency-Key` |
| `RG004` | High | Unjittered fixed or exponential backoff risking synchronized thundering-herd bursts |
| `RG005` | High / Medium | Timeout inversion (outer `AbortSignal` / `wait_for` shorter than inner retry sum), missing per-attempt timeout, or uncapped exponential backoff |
| `RG006` | High | Blind catch-all retries (`except Exception`, bare `catch`, `@retry` without `retry=`) on deterministic `400`/`401`/`403`/`404`/`422` errors |
| `RG007` | Medium | Custom `429` / rate-limit retry loops that ignore `Retry-After` headers |
| `RG008` | Critical / High | Unbounded loops (`while (true)`, `@retry()` without `stop=`) or excessive attempt budgets (`> 6`, e.g., `p-retry` default 11 attempts) |
| `RG009` | High | Streamed iterator observability span (`MLflow` / `OpenTelemetry`) closed in outer wrapper before iteration or missing in-generator `try/finally` |
| `RG010` | Medium | Streaming response (`stream: true` / `.stream()`) wrapped inside a retry boundary without pre-first-chunk reset protection |

---

## Architecture

<div align="center">
  <img src="./assets/architecture.svg" width="100%" alt="RetryGuard 4-Stage Static and Chaos Verification Pipeline" />
</div>

### Core Modules

- `src/catalog/sdk-profiles.ts` — Verified default retry and timeout behaviors across JS/TS and Python SDKs.
- `src/parsers/ts-extractor.ts` — TypeScript Compiler API AST extractor for SDK clients, wrappers, manual loops, timeouts, mutations, and async-generator spans.
- `src/parsers/python-extractor.ts` — Pure-TypeScript logical statement & indentation extractor for Python decorators (`tenacity`, `backoff`, `stamina`), SDK clients, `HTTPAdapter`/`httpx`, manual loops, and `mlflow`/OTel streaming generators.
- `src/analyzer/callgraph.ts` — Cross-file import resolution, callback scope traversal, multiplicative attempt propagation, cycle detection, and timeout-inversion checking.
- `src/analyzer/auditor.ts` — Evaluates `RG001`–`RG010`, deduplicates findings, scores resilience (`0–100`), and enforces `--max-raf` / `--fail-on` CI gates.
- `src/analyzer/patcher.ts` — Exact offset-based AST patcher emitting unified diffs and applying non-overlapping edits safely.
- `src/sim/chaos-engine.ts` — Deterministic 5-scenario chaos simulator and real local `node:http` + SSE fault-injection server.
- `src/reporters/` — Terminal, Markdown, SARIF v2.1.0, and self-contained interactive HTML reporters.

---

## CI Integration (GitHub Actions + SARIF)

```yaml
- name: RetryGuard Amplification Gate
  run: |
    npx retryguard audit . --max-raf 4 --fail-on high --format sarif --out retryguard.sarif
```

See [SKILL.md](./SKILL.md) to equip AI coding agents (Claude Code, Codex, Cursor, Gemini CLI) with RetryGuard guardrails.

---

## License

[MIT](./LICENSE) — Copyright (c) 2026 md1qamar.
