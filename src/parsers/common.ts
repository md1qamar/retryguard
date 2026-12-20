import fs from 'node:fs';
import path from 'node:path';
import type { Language, MutationSite } from '../types.js';

const DEFAULT_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-test',
  'build',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  '.mypy_cache',
  '.pytest_cache',
  '.next',
  '.turbo',
]);

const SUPPORTED_EXT_MAP = new Map<string, Language>([
  ['.ts', 'typescript'],
  ['.tsx', 'typescript'],
  ['.mts', 'typescript'],
  ['.cts', 'typescript'],
  ['.js', 'javascript'],
  ['.jsx', 'javascript'],
  ['.mjs', 'javascript'],
  ['.cjs', 'javascript'],
  ['.py', 'python'],
]);

export function detectLanguage(filePath: string): Language | undefined {
  const ext = path.extname(filePath).toLowerCase();
  return SUPPORTED_EXT_MAP.get(ext);
}

export function discoverSourceFiles(
  targetPath: string,
  excludePatterns: string[] = []
): string[] {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Target path does not exist: ${resolved}`);
  }

  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    return detectLanguage(resolved) ? [resolved] : [];
  }

  const normalizedExcludes = excludePatterns
    .map((p) => p.trim().replace(/\\/g, '/').toLowerCase())
    .filter(Boolean);

  const files: string[] = [];

  function walk(dir: string): void {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      const rel = path.relative(resolved, fullPath).replace(/\\/g, '/').toLowerCase();
      if (normalizedExcludes.some((ex) => rel.includes(ex))) continue;

      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && detectLanguage(fullPath)) {
        files.push(fullPath);
      }
    }
  }

  walk(resolved);
  files.sort((a, b) => a.localeCompare(b));
  return files;
}

export function extractSnippet(
  content: string,
  startLine: number,
  endLine?: number,
  maxLines = 8
): string {
  const lines = content.split(/\r?\n/);
  const from = Math.max(0, startLine - 1);
  const targetEnd = endLine ? Math.min(lines.length, endLine) : Math.min(lines.length, from + maxLines);
  const cappedEnd = Math.min(targetEnd, from + maxLines);
  return lines
    .slice(from, cappedEnd)
    .map((line, idx) => `${from + idx + 1}: ${line}`)
    .join('\n');
}

function stripCodeComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/(^|\s)#[^\n]*/g, '$1 ');
}

export function hasIdempotencySignal(text: string): boolean {
  const clean = stripCodeComments(text);
  return /\b(idempotency[_-]?key|x-idempotency-key|client_?request_?token|client_?token|dedup(?:lication)?_?(?:id|key)|idempotent)\b/i.test(
    clean
  );
}

export function hasNonRetryableErrorFilter(text: string): boolean {
  const clean = stripCodeComments(text);
  const checksStatusWhitelist =
    /(?:429|500|502|503|504)/.test(clean) &&
    (/(?:400|401|403|404|422)/.test(clean) ||
      /(?:>=?\s*500|===?\s*429|in\s*\(\s*429|\[\s*429)/.test(clean));
  const checksRetryAfterOrTransientClass =
    /\b(AbortError|bail|RateLimitError|APIConnectionError|InternalServerError|APITimeoutError|TimeoutError|ConnectionError|ConnectTimeout|ReadTimeout|TransientError|RetryableError|isRetryable|is_retryable|shouldRetry|should_retry|giveup|retry_if_exception|not_exception_type|BadRequestError|AuthenticationError|PermissionDeniedError|UnprocessableEntityError)\b/.test(
      clean
    );
  const checks4xxExclusion =
    /(?:400|401|403|404|422)\b.*(?:throw|raise|return\s+false|break|giveup|abort)/i.test(clean) ||
    /(?:status|status_code|statusCode)\s*(?:<|<=|!==?|!=)\s*(?:500|400|429)/.test(clean);

  return checksStatusWhitelist || checksRetryAfterOrTransientClass || checks4xxExclusion;
}

export function respectsRetryAfterSignal(text: string): boolean {
  return /retry[-_]?after/i.test(stripCodeComments(text));
}

export function detectJitterInText(text: string): boolean {
  return /\b(wait_exponential_jitter|wait_random_exponential|wait_random|full_jitter|decorrelated_jitter|jitter\s*=\s*(?!None\b|False\b|false\b|0\b)|randomize\s*:\s*true|Math\.random\s*\(|random\.(?:uniform|random|randint|gauss)|crypto\.randomInt)\b/.test(
    stripCodeComments(text)
  );
}

export function detectMaxBackoffCapInText(text: string): boolean {
  return /\b(max_wait|maxDelay|maxTimeout|max_time|max_value|maxBackoff|Math\.min\s*\(|min\s*\()\b/.test(
    stripCodeComments(text)
  );
}

const MUTATION_PATTERNS: Array<{
  kind: MutationSite['kind'];
  regex: RegExp;
  label: string;
}> = [
  {
    kind: 'payment',
    regex:
      /\b(?:stripe\.\w+\.(?:create|capture|confirm|refund)|charges\.create|paymentIntents\.create|payouts\.create|transfers\.create|billing\.charge|chargeCard|createCharge)\b/,
    label: 'Payment / billing mutation',
  },
  {
    kind: 'db-write',
    regex:
      /\b(?:prisma\.\w+\.(?:create|createMany|update|updateMany|delete|deleteMany)|db\.(?:insert|update|delete|execute)|(?:session|conn|cursor)\.(?:add|commit|execute)\s*\(\s*["']\s*(?:INSERT|UPDATE|DELETE)|\.insertOne\s*\(|\.insertMany\s*\(|\.updateOne\s*\()\b/i,
    label: 'Database write operation',
  },
  {
    kind: 'http-mutation',
    regex:
      /(?:\b(?:axios|httpx|requests|ky|got|client)\.(?:post|put|patch|delete)\s*\(|method\s*[:=]\s*['"`](?:POST|PUT|PATCH|DELETE)['"`])/i,
    label: 'Mutating HTTP request (POST/PUT/PATCH/DELETE)',
  },
  {
    kind: 'messaging',
    regex:
      /\b(?:sendEmail|sendMail|mailer\.send|twilio\.messages\.create|slack\.(?:chat\.)?postMessage|sns\.publish|sqs\.sendMessage)\b/,
    label: 'External message / notification dispatch',
  },
  {
    kind: 'fs-or-exec',
    regex:
      /\b(?:fs\.(?:writeFile|writeFileSync|appendFile|appendFileSync|unlink|rm)|child_process\.(?:exec|execSync|spawn)|subprocess\.(?:run|Popen)|os\.system)\b/,
    label: 'Filesystem or subprocess side-effect',
  },
  {
    kind: 'llm-call',
    regex: /\b(?:threads\.runs\.create|batches\.create|assistants\.create|files\.create)\b/,
    label: 'Stateful AI job/thread creation',
  },
];

export function detectMutationsInText(text: string, baseLine: number): MutationSite[] {
  const lines = text.split(/\r?\n/);
  const globalIdempotent = hasIdempotencySignal(text);
  const results: MutationSite[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] ?? '';
    const trimmed = lineText.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('#')) continue;

    for (const pattern of MUTATION_PATTERNS) {
      if (pattern.regex.test(lineText)) {
        const lineNum = baseLine + i;
        const key = `${pattern.kind}:${lineNum}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const localWindow = lines.slice(Math.max(0, i - 2), Math.min(lines.length, i + 6)).join('\n');
        results.push({
          kind: pattern.kind,
          label: pattern.label,
          line: lineNum,
          hasIdempotencyKey: globalIdempotent || hasIdempotencySignal(localWindow),
        });
      }
    }
  }

  return results;
}

export function parseDurationToMs(expr: string, defaultUnit: 'ms' | 's'): number | null {
  const trimmed = expr.trim().replace(/_/g, '');
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric >= 0) {
    return defaultUnit === 's' ? numeric * 1000 : numeric;
  }

  const mulMatch = trimmed.match(/^(\d+(?:\.\d+)?)\s*\*\s*(\d+(?:\.\d+)?)$/);
  if (mulMatch) {
    const a = Number(mulMatch[1]);
    const b = Number(mulMatch[2]);
    if (Number.isFinite(a) && Number.isFinite(b)) {
      const prod = a * b;
      return defaultUnit === 's' ? prod * 1000 : prod;
    }
  }

  return null;
}

export function countLineOffset(content: string, offset: number): { line: number; column: number } {
  const prefix = content.slice(0, Math.max(0, offset));
  const lines = prefix.split(/\r?\n/);
  const last = lines[lines.length - 1] ?? '';
  return {
    line: lines.length,
    column: last.length + 1,
  };
}
