---
name: retryguard
description: Audit TypeScript, JavaScript, and Python repositories for compound SDK retry amplification (3x3=9), non-idempotent side-effect retries, unjittered thundering-herd storms, timeout inversions, and streamed-iterator observability span leaks.
---

# RetryGuard Agent Skill

Run `retryguard` whenever adding or modifying LLM SDK clients (`openai`, `@anthropic-ai/sdk`, `boto3`), HTTP clients (`got`, `ky`, `axios-retry`, `requests`, `httpx`), retry wrappers (`tenacity`, `backoff`, `p-retry`, `async-retry`, `cockatiel`), or streaming response observability spans (`mlflow`, OpenTelemetry).

## Rules for Coding Agents

1. **Eliminate Compound Retry Multiplication (`RG001`, `RG002`)**:
   - OpenAI (`OpenAI` / `AsyncOpenAI`) and Anthropic (`Anthropic` / `AsyncAnthropic`) SDKs default to `maxRetries = 2` / `max_retries = 2` (**3 total attempts**). `got`, `ky`, and AWS SDK/`boto3` also default to **3 attempts**; `p-retry` and `async-retry` default to **11 attempts** when `retries` is omitted.
   - Whenever wrapping an SDK call in `tenacity`, `backoff`, `p-retry`, `cockatiel`, or a custom loop, explicitly disable inner retries (`maxRetries: 0` in TS/JS, `max_retries=0` in Python, `maxAttempts: 1` in AWS SDK v3) or remove the outer wrapper.
2. **Protect Non-Idempotent Side Effects (`RG003`)**:
   - Never retry mutating `POST`/`PUT`/`PATCH`/`DELETE` requests, payment charges, DB inserts, emails, or stateful tool mutations without passing a deterministic `Idempotency-Key`.
3. **Require Full Jitter, Bounded Budgets & Transient Filtering (`RG004`, `RG006`, `RG007`, `RG008`)**:
   - Always pair exponential backoff with randomized jitter (`wait_exponential_jitter`, `backoff.full_jitter`, `randomize: true`), a `max` delay cap, and explicit stop limits.
   - Fail fast on `400`, `401`, `403`, `404`, `422`, `BadRequestError`, and `AuthenticationError`; honor `Retry-After` headers on `429`.
4. **Never Close Stream Spans in Synchronous Wrappers (`RG009`, `RG010`)**:
   - Manage OpenTelemetry/MLflow spans inside the generator body with `try ... finally` around `yield`, not in an outer wrapper that returns the generator.
   - Guard streamed LLM calls against mid-stream retries once partial chunks have been emitted.

## Quick Workflow

```bash
# 1. Audit codebase and enforce max 4x retry amplification gate
npx retryguard audit . --max-raf 4 --fail-on high

# 2. Preview or apply safe AST patches (e.g. maxRetries: 0 / max_retries=0)
npx retryguard fix .
npx retryguard fix . --apply

# 3. Verify live loopback HTTP & SSE stream resilience locally (zero paid APIs)
npx retryguard probe
```
