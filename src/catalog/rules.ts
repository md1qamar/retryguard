import type { RuleDefinition, RuleId } from '../types.js';

export const RULES: Record<RuleId, RuleDefinition> = {
  RG001: {
    id: 'RG001',
    defaultSeverity: 'critical',
    title: 'Compound SDK retry multiplication (3x3 = 9+)',
    description:
      'An outer retry wrapper, decorator, or manual retry loop invokes an SDK/HTTP client that already enables built-in retries by default (e.g., OpenAI/Anthropic maxRetries=2 -> 3 attempts, AWS SDK/boto3=3, got/ky=3).',
    remediation:
      'Disable inner SDK retries (maxRetries: 0 in JS/TS or max_retries=0 in Python) when controlled by an outer retry policy, or remove the outer retry loop and tune the SDK policy directly.',
  },
  RG002: {
    id: 'RG002',
    defaultSeverity: 'critical',
    title: 'Transitive nested retry chain across functions',
    description:
      'A function with retry logic calls another function (in the same file or an imported module) that also performs retries, compounding request amplification and worst-case latency multiplicatively.',
    remediation:
      'Keep retry policies exclusively at a single outer boundary or enforce a shared retry budget; pass a non-retrying inner transport or flag to downstream helpers.',
  },
  RG003: {
    id: 'RG003',
    defaultSeverity: 'high',
    title: 'Non-idempotent side-effect inside retry without idempotency key',
    description:
      'A retry boundary wraps a mutating operation (HTTP POST/PUT/DELETE/PATCH, payment/charge, DB insert/update/delete, email, file write, or shell exec) without providing an Idempotency-Key or deduplication token.',
    remediation:
      'Attach a deterministic Idempotency-Key header/option per logical operation before retrying, or exclude non-idempotent mutations from automatic retry.',
  },
  RG004: {
    id: 'RG004',
    defaultSeverity: 'high',
    title: 'Unjittered retry backoff (thundering herd storm)',
    description:
      'Retry delays are fixed or deterministic exponential without randomized jitter, causing concurrent callers/agent workers to synchronize and amplify upstream overload.',
    remediation:
      'Use full/decorrelated jitter (e.g. tenacity wait_exponential_jitter, backoff.full_jitter, p-retry randomize: true, or Math.random() jitter scaling).',
  },
  RG005: {
    id: 'RG005',
    defaultSeverity: 'high',
    title: 'Timeout inversion or missing timeout / backoff cap',
    description:
      'Either an outer deadline/AbortSignal is shorter than the inner retry chain worst-case runtime (creating orphaned zombie requests that still burn tokens), or requests/backoff lack an upper timeout/max-wait bound.',
    remediation:
      'Set explicit per-attempt timeouts (e.g., timeout=30.0 / AbortSignal.timeout), bound max exponential backoff, and propagate the remaining outer deadline/AbortSignal into inner SDK calls.',
  },
  RG006: {
    id: 'RG006',
    defaultSeverity: 'high',
    title: 'Blind catch-all retry on non-retryable client or code errors',
    description:
      'Retry policy catches broad exceptions (except Exception / bare catch) without excluding deterministic client errors (400, 401, 403, 404, 422, BadRequestError, AuthenticationError, TypeError).',
    remediation:
      'Restrict retries to transient failures (429, 5xx, network/timeout errors) using explicit predicates or status-code allowlists.',
  },
  RG007: {
    id: 'RG007',
    defaultSeverity: 'medium',
    title: 'Custom 429 retry loop ignores Retry-After header',
    description:
      'Custom retry logic checks for rate limits or status 429 without honoring Retry-After / retry-after-ms headers, causing premature retries against rate-limit windows.',
    remediation:
      'Parse Retry-After (seconds or HTTP date) and retry-after-ms headers, clamping to your max backoff budget before sleeping.',
  },
  RG008: {
    id: 'RG008',
    defaultSeverity: 'critical',
    title: 'Unbounded or excessive retry budget',
    description:
      'Retry configuration lacks a termination bound (e.g., while (true), tenacity @retry without stop=, p-retry default 10 retries = 11 attempts) or exceeds safe attempt budget.',
    remediation:
      'Always set an explicit stop condition (e.g., stop_after_attempt(3), retries: 3) and consider a process-wide retry budget or circuit breaker.',
  },
  RG009: {
    id: 'RG009',
    defaultSeverity: 'high',
    title: 'Streamed iterator observability span leak or premature close',
    description:
      'An observability span (MLflow/OpenTelemetry) is ended in a synchronous wrapper before an async generator/stream yields chunks, or lacks an in-generator try/finally guard for early break/mid-stream errors.',
    remediation:
      'Move span lifecycle management inside the async generator body with try/finally (and record errors cleanly on exception or early return), rather than ending the span when returning the iterator.',
  },
  RG010: {
    id: 'RG010',
    defaultSeverity: 'medium',
    title: 'Streaming call wrapped in retry without partial-chunk guard',
    description:
      'A streaming LLM/HTTP call (stream: true / stream=True / .stream()) is inside a retry loop without stream-reset or pre-first-chunk gating, risking duplicated partial chunks or double-billed streams.',
    remediation:
      'Only retry streaming requests before the first chunk is emitted to downstream consumers, or mark chunks with sequence/reset tokens.',
  },
};

export const RULE_LIST: RuleDefinition[] = Object.values(RULES);
