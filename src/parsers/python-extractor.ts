import { findSdkProfileByConstructor } from '../catalog/sdk-profiles.js';
import type {
  BackoffKind,
  CallReference,
  ConstructorRange,
  ExtractedFile,
  ImportMapping,
  ParsedFunction,
  RetrySite,
  StreamSpanSite,
} from '../types.js';
import {
  countLineOffset,
  detectJitterInText,
  detectMaxBackoffCapInText,
  detectMutationsInText,
  extractSnippet,
  hasIdempotencySignal,
  hasNonRetryableErrorFilter,
  parseDurationToMs,
  respectsRetryAfterSignal,
} from './common.js';

interface LogicalStatement {
  text: string;
  indent: number;
  startLine: number;
  endLine: number;
  startOffset: number;
  endOffset: number;
}

function scanPythonLogicalStatements(content: string): LogicalStatement[] {
  const statements: LogicalStatement[] = [];
  let i = 0;
  const len = content.length;
  let line = 1;

  let parenDepth = 0;
  let inQuote: string | null = null;
  let stmtStartOffset = -1;
  let stmtStartLine = 1;
  let stmtIndent = 0;
  let lineStart = true;
  let currentLineIndent = 0;
  let lastNonWsOffset = 0;

  function flush(endOffset: number, endLine: number): void {
    if (stmtStartOffset === -1) return;
    const raw = content.slice(stmtStartOffset, endOffset).trimEnd();
    if (raw.trim().length > 0 && !raw.trim().startsWith('#')) {
      statements.push({
        text: raw,
        indent: stmtIndent,
        startLine: stmtStartLine,
        endLine,
        startOffset: stmtStartOffset,
        endOffset: Math.min(endOffset, stmtStartOffset + raw.length),
      });
    }
    stmtStartOffset = -1;
  }

  while (i < len) {
    const ch = content[i]!;
    const next2 = content.slice(i, i + 3);

    if (inQuote) {
      if (ch === '\\' && inQuote.length === 1) {
        i += 2;
        continue;
      }
      if (inQuote.length === 3 && next2 === inQuote) {
        inQuote = null;
        lastNonWsOffset = i + 3;
        i += 3;
        continue;
      }
      if (inQuote.length === 1 && ch === inQuote) {
        inQuote = null;
        lastNonWsOffset = i + 1;
        i += 1;
        continue;
      }
      if (ch === '\n') line++;
      i++;
      continue;
    }

    if (ch === '#') {
      while (i < len && content[i] !== '\n') i++;
      continue;
    }

    if (next2 === '"""' || next2 === "'''") {
      if (stmtStartOffset === -1) {
        stmtStartOffset = i;
        stmtStartLine = line;
        stmtIndent = currentLineIndent;
      }
      inQuote = next2;
      i += 3;
      continue;
    }

    if (ch === '"' || ch === "'") {
      if (stmtStartOffset === -1) {
        stmtStartOffset = i;
        stmtStartLine = line;
        stmtIndent = currentLineIndent;
      }
      inQuote = ch;
      i += 1;
      continue;
    }

    if (ch === '\r') {
      i++;
      continue;
    }

    if (ch === '\n') {
      const prevBackslash = i > 0 && content[i - 1] === '\\';
      if (parenDepth === 0 && !prevBackslash) {
        flush(lastNonWsOffset || i, line);
      }
      line++;
      lineStart = true;
      currentLineIndent = 0;
      i++;
      continue;
    }

    if (lineStart && (ch === ' ' || ch === '\t')) {
      currentLineIndent += ch === '\t' ? 4 : 1;
      i++;
      continue;
    }

    lineStart = false;
    if (ch !== ' ' && ch !== '\t') {
      if (stmtStartOffset === -1) {
        stmtStartOffset = i;
        stmtStartLine = line;
        stmtIndent = currentLineIndent;
      }
      lastNonWsOffset = i + 1;
    }

    if (ch === '(' || ch === '[' || ch === '{') parenDepth++;
    else if (ch === ')' || ch === ']' || ch === '}') parenDepth = Math.max(0, parenDepth - 1);

    i++;
  }

  flush(len, line);
  return statements;
}

function findBalancedParenRange(
  text: string,
  openIdx: number
): { argsText: string; closeIdx: number } | null {
  if (text[openIdx] !== '(') return null;
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) {
        return {
          argsText: text.slice(openIdx + 1, i),
          closeIdx: i,
        };
      }
    }
  }
  return null;
}

function extractKeywordArg(argsText: string, key: string): string | undefined {
  const regex = new RegExp(`(?:^|,|\\s)${key}\\s*=\\s*`);
  const match = regex.exec(argsText);
  if (!match) return undefined;
  let pos = match.index + match[0].length;
  let depth = 0;
  let quote: string | null = null;
  const start = pos;
  while (pos < argsText.length) {
    const ch = argsText[pos]!;
    if (quote) {
      if (ch === '\\') {
        pos += 2;
        continue;
      }
      if (ch === quote) quote = null;
      pos++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      pos++;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) break;
      depth--;
    } else if (ch === ',' && depth === 0) {
      break;
    }
    pos++;
  }
  return argsText.slice(start, pos).trim();
}

function parseTenacityOrBackoffDecorator(
  decoratorText: string
): {
  library: string;
  maxAttempts: number | null;
  explicitStop: boolean;
  backoff: BackoffKind;
  hasJitter: boolean;
  hasMaxBackoffCap: boolean;
  catchesBroadly: boolean;
  filtersNonRetryableErrors: boolean;
} | null {
  const isTenacity = /^@(?:tenacity\.)?retry\b/.test(decoratorText);
  const isBackoff = /^@backoff\.(?:on_exception|on_predicate)\b/.test(decoratorText);
  const isStamina = /^@stamina\.retry\b/.test(decoratorText);

  if (!isTenacity && !isBackoff && !isStamina) return null;

  const openIdx = decoratorText.indexOf('(');
  const argsText =
    openIdx !== -1 ? (findBalancedParenRange(decoratorText, openIdx)?.argsText ?? '') : '';

  if (isTenacity) {
    const stopArg = extractKeywordArg(argsText, 'stop');
    let maxAttempts: number | null = null;
    let explicitStop = false;

    if (stopArg) {
      explicitStop = true;
      const attemptMatch = stopArg.match(/stop_after_attempt\s*\(\s*(\d+)\s*\)/);
      if (attemptMatch?.[1]) {
        maxAttempts = Number(attemptMatch[1]);
      }
    }

    const waitArg = extractKeywordArg(argsText, 'wait') ?? '';
    let hasJitter = false;
    let backoff: BackoffKind = 'none';
    if (/wait_exponential_jitter|wait_random_exponential|wait_random/.test(waitArg)) {
      hasJitter = true;
      backoff = 'exponential-jitter';
    } else if (/wait_exponential/.test(waitArg)) {
      hasJitter = /wait_random/.test(waitArg);
      backoff = hasJitter ? 'exponential-jitter' : 'exponential-no-jitter';
    } else if (/wait_fixed/.test(waitArg)) {
      hasJitter = /wait_random/.test(waitArg);
      backoff = hasJitter ? 'fixed-jitter' : 'fixed-no-jitter';
    } else if (waitArg.length === 0) {
      hasJitter = false;
      backoff = 'none';
    }

    const hasMaxBackoffCap =
      /\bmax\s*=/.test(waitArg) || /wait_none/.test(waitArg);

    const retryArg = extractKeywordArg(argsText, 'retry') ?? '';
    const filters =
      retryArg.length > 0 &&
      !/retry_if_exception_type\s*\(\s*(?:Exception|BaseException)\s*\)/.test(retryArg) &&
      (hasNonRetryableErrorFilter(retryArg) ||
        /retry_if_exception_type\s*\([^)]+\)/.test(retryArg) ||
        /retry_if_not_exception_type/.test(retryArg));

    return {
      library: 'tenacity',
      maxAttempts,
      explicitStop,
      backoff,
      hasJitter,
      hasMaxBackoffCap,
      catchesBroadly: !filters,
      filtersNonRetryableErrors: filters,
    };
  }

  if (isBackoff) {
    const maxTriesArg = extractKeywordArg(argsText, 'max_tries');
    const maxTimeArg = extractKeywordArg(argsText, 'max_time');
    const maxAttempts =
      maxTriesArg && /^\d+$/.test(maxTriesArg) ? Number(maxTriesArg) : null;
    const explicitStop = Boolean(maxTriesArg || maxTimeArg);

    const jitterArg = extractKeywordArg(argsText, 'jitter');
    // In Python backoff, expo defaults to full_jitter unless jitter=None is set
    const hasJitter = jitterArg === undefined ? !/backoff\.constant/.test(argsText) : jitterArg !== 'None';
    const isExpo = /backoff\.expo/.test(argsText);
    const backoff: BackoffKind = isExpo
      ? hasJitter
        ? 'exponential-jitter'
        : 'exponential-no-jitter'
      : hasJitter
        ? 'fixed-jitter'
        : 'fixed-no-jitter';

    const hasMaxBackoffCap = /\bmax_value\s*=/.test(argsText) || Boolean(maxTimeArg);
    const giveupArg = extractKeywordArg(argsText, 'giveup');
    const catchesBroadly =
      (/\bException\b/.test(argsText) || /\bBaseException\b/.test(argsText)) && !giveupArg;

    return {
      library: 'backoff',
      maxAttempts,
      explicitStop,
      backoff,
      hasJitter,
      hasMaxBackoffCap,
      catchesBroadly,
      filtersNonRetryableErrors: !catchesBroadly,
    };
  }

  // stamina
  const attemptsArg = extractKeywordArg(argsText, 'attempts');
  const maxAttempts =
    attemptsArg && /^\d+$/.test(attemptsArg) ? Number(attemptsArg) : 10;
  return {
    library: 'stamina',
    maxAttempts,
    explicitStop: Boolean(attemptsArg),
    backoff: 'exponential-jitter',
    hasJitter: true,
    hasMaxBackoffCap: true,
    catchesBroadly: /\bException\b/.test(argsText),
    filtersNonRetryableErrors: !/\bException\b/.test(argsText),
  };
}

export function extractPythonFile(
  filePath: string,
  relPath: string,
  content: string
): ExtractedFile {
  const statements = scanPythonLogicalStatements(content);
  const imports: ImportMapping[] = [];
  const functions: ParsedFunction[] = [];
  const retrySites: RetrySite[] = [];
  const streamSpans: StreamSpanSite[] = [];
  const clientBindings: Record<string, string> = {};

  const lines = content.split(/\r?\n/);

  const moduleFn: ParsedFunction = {
    id: `${relPath}::<module>@1`,
    file: relPath,
    name: '<module>',
    qualifiedName: '<module>',
    language: 'python',
    line: 1,
    endLine: lines.length,
    isAsync: false,
    isGenerator: false,
    calls: [],
    outerTimeoutMs: null,
    hasOuterAbortTimeout: false,
  };
  functions.push(moduleFn);

  // 1. Parse imports
  for (const stmt of statements) {
    const fromMatch = stmt.text.match(/^from\s+([\w.]+)\s+import\s+(.+)$/s);
    if (fromMatch?.[1] && fromMatch[2]) {
      const sourceSpecifier = fromMatch[1];
      const names = fromMatch[2].replace(/[()]/g, '').split(',');
      for (const item of names) {
        const cleaned = item.trim();
        if (!cleaned) continue;
        const asMatch = cleaned.match(/^(\w+)\s+as\s+(\w+)$/);
        if (asMatch?.[1] && asMatch[2]) {
          imports.push({
            importedName: asMatch[1],
            localName: asMatch[2],
            sourceSpecifier,
          });
        } else {
          imports.push({
            importedName: cleaned,
            localName: cleaned,
            sourceSpecifier,
          });
        }
      }
      continue;
    }

    const impMatch = stmt.text.match(/^import\s+(.+)$/);
    if (impMatch?.[1]) {
      for (const part of impMatch[1].split(',')) {
        const cleaned = part.trim();
        const asMatch = cleaned.match(/^([\w.]+)\s+as\s+(\w+)$/);
        if (asMatch?.[1] && asMatch[2]) {
          imports.push({
            importedName: asMatch[1],
            localName: asMatch[2],
            sourceSpecifier: asMatch[1],
          });
        } else if (cleaned) {
          imports.push({
            importedName: cleaned,
            localName: cleaned,
            sourceSpecifier: cleaned,
          });
        }
      }
    }
  }

  // 2. Group functions and their decorator lists
  interface FnMeta {
    fn: ParsedFunction;
    indent: number;
    decorators: LogicalStatement[];
    bodyStatements: LogicalStatement[];
    bodyText: string;
  }

  const fnMetas: FnMeta[] = [];
  let pendingDecorators: LogicalStatement[] = [];

  for (let idx = 0; idx < statements.length; idx++) {
    const stmt = statements[idx]!;
    if (stmt.text.startsWith('@')) {
      pendingDecorators.push(stmt);
      continue;
    }

    const defMatch = stmt.text.match(/^(async\s+)?def\s+(\w+)\s*\(/);
    if (defMatch?.[2]) {
      const isAsync = Boolean(defMatch[1]);
      const fnName = defMatch[2];
      const defIndent = stmt.indent;

      // Find function end statement
      let endLine = lines.length;
      const bodyStatements: LogicalStatement[] = [];
      for (let j = idx + 1; j < statements.length; j++) {
        const nextStmt = statements[j]!;
        if (nextStmt.indent <= defIndent) {
          endLine = Math.max(stmt.endLine, nextStmt.startLine - 1);
          break;
        }
        bodyStatements.push(nextStmt);
      }
      if (bodyStatements.length > 0 && endLine === lines.length) {
        endLine = bodyStatements[bodyStatements.length - 1]!.endLine;
      }

      const bodyText = lines.slice(stmt.startLine - 1, endLine).join('\n');
      const isGenerator = /\byield\b/.test(bodyText);

      // Check outer timeout wrappers like asyncio.wait_for(..., timeout=N)
      let outerTimeoutMs: number | null = null;
      const waitForMatch = bodyText.match(/asyncio\.wait_for\s*\([^)]*timeout\s*=\s*([\d._*]+)/);
      if (waitForMatch?.[1]) {
        outerTimeoutMs = parseDurationToMs(waitForMatch[1], 's');
      }

      const fn: ParsedFunction = {
        id: `${relPath}::${fnName}@${stmt.startLine}`,
        file: relPath,
        name: fnName,
        qualifiedName: fnName,
        language: 'python',
        line: stmt.startLine,
        endLine,
        isAsync,
        isGenerator,
        calls: [],
        outerTimeoutMs,
        hasOuterAbortTimeout: outerTimeoutMs !== null || /asyncio\.timeout\s*\(/.test(bodyText),
      };
      functions.push(fn);
      fnMetas.push({
        fn,
        indent: defIndent,
        decorators: pendingDecorators,
        bodyStatements,
        bodyText,
      });
      pendingDecorators = [];
      continue;
    }

    pendingDecorators = [];
  }

  // Helper to find deepest enclosing function for a line
  function findEnclosingFn(lineNum: number): ParsedFunction {
    let best = moduleFn;
    for (const meta of fnMetas) {
      if (lineNum >= meta.fn.line && lineNum <= meta.fn.endLine) {
        if (meta.fn.line >= best.line) best = meta.fn;
      }
    }
    return best;
  }

  // 3. Process decorator retries + function body patterns
  for (const meta of fnMetas) {
    const { fn, decorators, bodyText, bodyStatements } = meta;
    let fnHasDecoratorRetry = false;

    for (const dec of decorators) {
      const parsed = parseTenacityOrBackoffDecorator(dec.text);
      if (!parsed) continue;
      fnHasDecoratorRetry = true;
      retrySites.push({
        id: `${relPath}:dec:${dec.startLine}:1`,
        file: relPath,
        language: 'python',
        functionName: fn.name,
        functionId: fn.id,
        kind: 'decorator',
        library: parsed.library,
        line: dec.startLine,
        endLine: fn.endLine,
        column: 1,
        maxAttempts: parsed.maxAttempts,
        explicitRetryConfig: parsed.explicitStop,
        usesDefaultSdkRetries: false,
        backoff: parsed.backoff,
        hasJitter: parsed.hasJitter,
        hasMaxBackoffCap: parsed.hasMaxBackoffCap,
        perAttemptTimeoutMs: fn.outerTimeoutMs,
        hasExplicitTimeout: fn.hasOuterAbortTimeout,
        catchesBroadly: parsed.catchesBroadly,
        filtersNonRetryableErrors: parsed.filtersNonRetryableErrors,
        respectsRetryAfter: respectsRetryAfterSignal(bodyText),
        hasIdempotencyKey: hasIdempotencySignal(bodyText),
        mutationsInside: detectMutationsInText(bodyText, fn.line),
        streamsInside:
          /stream\s*=\s*True|\.stream\s*\(/.test(bodyText)
            ? [`stream@${fn.line}`]
            : [],
        snippet: extractSnippet(content, dec.startLine, Math.min(fn.endLine, dec.startLine + 8), 9),
      });
    }

    // Check `for attempt in Retrying(...)` / `async for attempt in AsyncRetrying(...)`
    for (const st of bodyStatements) {
      const retryingMatch = st.text.match(/(?:Async)?Retrying\s*\(/);
      if (retryingMatch) {
        const openIdx = st.text.indexOf('(', retryingMatch.index);
        const argsText =
          openIdx !== -1 ? (findBalancedParenRange(st.text, openIdx)?.argsText ?? '') : '';
        const synthDec = `@retry(${argsText})`;
        const parsed = parseTenacityOrBackoffDecorator(synthDec);
        if (parsed) {
          retrySites.push({
            id: `${relPath}:retrying:${st.startLine}:1`,
            file: relPath,
            language: 'python',
            functionName: fn.name,
            functionId: fn.id,
            kind: 'wrapper',
            library: 'tenacity',
            line: st.startLine,
            endLine: fn.endLine,
            column: st.indent + 1,
            maxAttempts: parsed.maxAttempts,
            explicitRetryConfig: parsed.explicitStop,
            usesDefaultSdkRetries: false,
            backoff: parsed.backoff,
            hasJitter: parsed.hasJitter,
            hasMaxBackoffCap: parsed.hasMaxBackoffCap,
            perAttemptTimeoutMs: fn.outerTimeoutMs,
            hasExplicitTimeout: fn.hasOuterAbortTimeout,
            catchesBroadly: parsed.catchesBroadly,
            filtersNonRetryableErrors: parsed.filtersNonRetryableErrors,
            respectsRetryAfter: respectsRetryAfterSignal(bodyText),
            hasIdempotencyKey: hasIdempotencySignal(bodyText),
            mutationsInside: detectMutationsInText(bodyText, fn.line),
            streamsInside:
              /stream\s*=\s*True|\.stream\s*\(/.test(bodyText)
                ? [`stream@${fn.line}`]
                : [],
            snippet: extractSnippet(content, st.startLine, fn.endLine, 8),
          });
        }
      }

      // Check manual Python retry loops (`for attempt in range(N):` / `while True:` / `while retries < N:`)
      const forRangeMatch = st.text.match(
        /^for\s+(\w+)\s+in\s+range\s*\(\s*([^)]+)\s*\)\s*:/
      );
      const whileMatch = st.text.match(/^while\s+(.+?)\s*:/);
      if (forRangeMatch || whileMatch) {
        let loopEndLine = fn.endLine;
        for (const afterStmt of bodyStatements) {
          if (afterStmt.startLine > st.startLine && afterStmt.indent <= st.indent) {
            loopEndLine = afterStmt.startLine - 1;
            break;
          }
        }
        const loopText = lines.slice(st.startLine - 1, loopEndLine).join('\n');
        const hasExceptAndRetryCue =
          /\bexcept\b/.test(loopText) &&
          /\b(?:sleep|retry|retries|attempt|429|status_code)\b/i.test(loopText);

        if (hasExceptAndRetryCue) {
          let maxAttempts: number | null = null;
          let explicitStop = false;
          if (forRangeMatch?.[2]) {
            const rangeArgs = forRangeMatch[2].split(',').map((s) => s.trim());
            if (rangeArgs.length === 1 && /^\d+$/.test(rangeArgs[0]!)) {
              maxAttempts = Number(rangeArgs[0]);
              explicitStop = true;
            } else if (rangeArgs.length >= 2 && /^\d+$/.test(rangeArgs[0]!) && /^\d+$/.test(rangeArgs[1]!)) {
              maxAttempts = Math.max(1, Number(rangeArgs[1]) - Number(rangeArgs[0]));
              explicitStop = true;
            }
          } else if (whileMatch?.[1]) {
            const cond = whileMatch[1].trim();
            if (cond !== 'True') {
              const lt = cond.match(/\w+\s*(<=?)\s*(\d+)/);
              if (lt?.[2]) {
                maxAttempts = lt[1] === '<=' ? Number(lt[2]) + 1 : Number(lt[2]);
                explicitStop = true;
              }
            }
          }

          const hasJitter = detectJitterInText(loopText);
          const isExpo = /\b2\s*\*\*\s*\w+|\bpow\s*\(\s*2/.test(loopText);
          const backoff: BackoffKind = isExpo
            ? hasJitter
              ? 'exponential-jitter'
              : 'exponential-no-jitter'
            : hasJitter
              ? 'fixed-jitter'
              : 'fixed-no-jitter';

          const filters =
            hasNonRetryableErrorFilter(loopText) &&
            !/except\s+(?:Exception|BaseException)?\s*(?:as\s+\w+)?\s*:(?![\s\S]*(?:400|401|403|404|422|status_code))/.test(
              loopText
            );

          const reqTimeoutMatch = loopText.match(/\btimeout\s*=\s*([\d._*]+)/);
          const perAttemptTimeoutMs = reqTimeoutMatch?.[1]
            ? parseDurationToMs(reqTimeoutMatch[1], 's')
            : null;

          retrySites.push({
            id: `${relPath}:pyloop:${st.startLine}:1`,
            file: relPath,
            language: 'python',
            functionName: fn.name,
            functionId: fn.id,
            kind: 'manual-loop',
            library: 'manual-retry-loop',
            line: st.startLine,
            endLine: loopEndLine,
            column: st.indent + 1,
            maxAttempts,
            explicitRetryConfig: explicitStop,
            usesDefaultSdkRetries: false,
            backoff,
            hasJitter,
            hasMaxBackoffCap: detectMaxBackoffCapInText(loopText),
            perAttemptTimeoutMs,
            hasExplicitTimeout: perAttemptTimeoutMs !== null || /\btimeout\s*=/.test(loopText),
            catchesBroadly: !filters,
            filtersNonRetryableErrors: filters,
            respectsRetryAfter: respectsRetryAfterSignal(loopText),
            hasIdempotencyKey: hasIdempotencySignal(loopText),
            mutationsInside: detectMutationsInText(loopText, st.startLine),
            streamsInside:
              /stream\s*=\s*True|\.stream\s*\(/.test(loopText)
                ? [`stream@${st.startLine}`]
                : [],
            snippet: extractSnippet(content, st.startLine, loopEndLine, 8),
          });
        }
      }
    }

    // Check Python stream span lifecycle (`mlflow.start_span`, `tracer.start_as_current_span`, `span.end`)
    const hasSpanApi =
      /\b(?:mlflow\.start_span|start_as_current_span|start_span|tracer\.)/.test(bodyText);
    if (hasSpanApi) {
      const spanLineIdx = bodyText
        .split(/\r?\n/)
        .findIndex((l) => /start_span|start_as_current_span/.test(l));
      const spanLine = fn.line + Math.max(0, spanLineIdx);
      const spanLib = /mlflow/i.test(bodyText) ? 'mlflow' : 'opentelemetry';

      const usesWithSpan = /\bwith\s+.*(?:start_span|start_as_current_span)\b/.test(bodyText);
      const returnsNestedGen =
        /with\s+.*(?:start_span|start_as_current_span)[\s\S]*?(?:def\s+\w+\s*\([^)]*\)[\s\S]*\byield\b[\s\S]*return\s+\w+\s*\(|return\s*\([^)]*\bfor\b[^)]+\bin\b)/.test(
          bodyText
        );

      if (returnsNestedGen) {
        streamSpans.push({
          id: `${relPath}:pyspan:${spanLine}:1`,
          file: relPath,
          language: 'python',
          functionName: fn.name,
          line: spanLine,
          endLine: fn.endLine,
          spanLibrary: spanLib,
          issueKind: 'premature-outer-finally',
          snippet: extractSnippet(content, fn.line, fn.endLine, 12),
        });
      } else if (fn.isGenerator && usesWithSpan) {
        // Check if `yield` is inside the `with` block
        const yieldInWith =
          /with\s+.*(?:start_span|start_as_current_span)[\s\S]*\byield\b/.test(bodyText);
        streamSpans.push({
          id: `${relPath}:pyspan:${spanLine}:1`,
          file: relPath,
          language: 'python',
          functionName: fn.name,
          line: spanLine,
          endLine: fn.endLine,
          spanLibrary: spanLib,
          issueKind: yieldInWith ? 'safe' : 'missing-in-generator-finally',
          snippet: extractSnippet(content, fn.line, fn.endLine, 10),
        });
      } else if (fn.isGenerator && /\.end\s*\(/.test(bodyText)) {
        const hasTryFinallyYield =
          /try\s*:[\s\S]*\byield\b[\s\S]*finally\s*:[\s\S]*\.end\s*\(/.test(bodyText);
        streamSpans.push({
          id: `${relPath}:pyspan:${spanLine}:1`,
          file: relPath,
          language: 'python',
          functionName: fn.name,
          line: spanLine,
          endLine: fn.endLine,
          spanLibrary: spanLib,
          issueKind: hasTryFinallyYield ? 'safe' : 'missing-in-generator-finally',
          snippet: extractSnippet(content, fn.line, fn.endLine, 10),
        });
      }
    }

    // Extract function calls within fn body
    const callRegex = /\b(?:([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\.)?([A-Za-z_]\w*)\s*\(/g;
    const pyKeywords = new Set([
      'if', 'elif', 'while', 'for', 'return', 'yield', 'def', 'class', 'with',
      'except', 'print', 'len', 'range', 'str', 'int', 'float', 'dict', 'list', 'set', 'tuple',
    ]);
    for (const st of bodyStatements) {
      let m: RegExpExecArray | null;
      callRegex.lastIndex = 0;
      while ((m = callRegex.exec(st.text)) !== null) {
        const receiver = m[1];
        const callee = m[2];
        if (!callee || pyKeywords.has(callee)) continue;
        const { line } = countLineOffset(content, st.startOffset + m.index);
        const call: CallReference = {
          calleeName: callee,
          ...(receiver ? { receiverName: receiver } : {}),
          line,
          column: 1,
          isInsideRetry: fnHasDecoratorRetry,
          isStreamingCall:
            callee === 'stream' ||
            /stream\s*=\s*True/.test(st.text),
        };
        fn.calls.push(call);
      }
    }
  }

  // 4. Scan all statements for Python SDK Client instantiations & HTTP adapters
  const sdkPatterns: Array<{ regex: RegExp; ctorKey: string }> = [
    { regex: /\b(?:(?:openai|anthropic)\.)?(AsyncOpenAI|OpenAI|AsyncAzureOpenAI|AzureOpenAI|AsyncAnthropic|Anthropic|AnthropicBedrock|AnthropicVertex)\s*\(/g, ctorKey: '' },
    { regex: /\b(boto3\.(?:client|resource))\s*\(/g, ctorKey: 'boto3.client' },
    { regex: /\b(HTTPAdapter)\s*\(/g, ctorKey: 'HTTPAdapter' },
    { regex: /\b(httpx\.(?:Async)?HTTPTransport)\s*\(/g, ctorKey: 'httpx.HTTPTransport' },
  ];

  for (const stmt of statements) {
    if (stmt.text.startsWith('def ') || stmt.text.startsWith('async def ') || stmt.text.startsWith('import ') || stmt.text.startsWith('from ')) {
      continue;
    }

    for (const pat of sdkPatterns) {
      pat.regex.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = pat.regex.exec(stmt.text)) !== null) {
        const matchedName = m[1]!;
        const ctorName = pat.ctorKey || matchedName;
        const openRelIdx = stmt.text.indexOf('(', m.index);
        if (openRelIdx === -1) continue;
        const balanced = findBalancedParenRange(stmt.text, openRelIdx);
        if (!balanced) continue;

        const argsText = balanced.argsText;
        const absStart = stmt.startOffset + m.index;
        const absEnd = stmt.startOffset + balanced.closeIdx + 1;
        const loc = countLineOffset(content, absStart);
        const scope = findEnclosingFn(loc.line);

        // Variable binding check (e.g. `client = OpenAI(...)` or `session.mount(..., HTTPAdapter(...))`)
        const beforeMatch = stmt.text.slice(0, m.index);
        const assignMatch = beforeMatch.match(
          /^\s*(?:self\.)?([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*$/
        );
        const mountMatch = beforeMatch.match(/\b(?:self\.)?([A-Za-z_]\w*)\.mount\s*\(/);
        const varName = assignMatch?.[1] ?? mountMatch?.[1];

        if (ctorName === 'HTTPAdapter') {
          const mrArg = extractKeywordArg(argsText, 'max_retries');
          let maxAttempts = 1;
          let explicit = false;
          if (mrArg) {
            explicit = true;
            if (/^\d+$/.test(mrArg)) {
              maxAttempts = Number(mrArg) + 1;
            } else {
              const totalMatch = mrArg.match(/total\s*=\s*(\d+)/);
              if (totalMatch?.[1]) maxAttempts = Number(totalMatch[1]) + 1;
              else if (/Retry\s*\(/.test(mrArg)) maxAttempts = 4; // urllib3 Retry default
            }
          }
          if (maxAttempts > 1) {
            const siteId = `${relPath}:adapter:${loc.line}:${loc.column}`;
            if (varName) {
              clientBindings[varName] = siteId;
            }
            retrySites.push({
              id: siteId,
              file: relPath,
              language: 'python',
              functionName: scope.name,
              functionId: scope.id,
              kind: 'http-adapter',
              library: 'requests HTTPAdapter',
              line: loc.line,
              endLine: stmt.endLine,
              column: loc.column,
              maxAttempts,
              explicitRetryConfig: explicit,
              usesDefaultSdkRetries: false,
              backoff: /backoff_factor/.test(argsText) ? 'exponential-no-jitter' : 'fixed-no-jitter',
              hasJitter: false,
              hasMaxBackoffCap: /backoff_max/.test(argsText),
              perAttemptTimeoutMs: null,
              hasExplicitTimeout: false,
              catchesBroadly: false,
              filtersNonRetryableErrors: true,
              respectsRetryAfter: /respect_retry_after_header\s*=\s*False/.test(argsText) ? false : true,
              hasIdempotencyKey: false,
              mutationsInside: [],
              streamsInside: [],
              ...(varName ? { variableName: varName } : {}),
              snippet: extractSnippet(content, loc.line, stmt.endLine, 6),
            });
          }
          continue;
        }

        if (ctorName === 'httpx.HTTPTransport') {
          const rArg = extractKeywordArg(argsText, 'retries');
          const rVal = rArg && /^\d+$/.test(rArg) ? Number(rArg) : 0;
          if (rVal > 0) {
            retrySites.push({
              id: `${relPath}:httpx:${loc.line}:${loc.column}`,
              file: relPath,
              language: 'python',
              functionName: scope.name,
              functionId: scope.id,
              kind: 'http-adapter',
              library: 'httpx Transport',
              line: loc.line,
              endLine: stmt.endLine,
              column: loc.column,
              maxAttempts: rVal + 1,
              explicitRetryConfig: true,
              usesDefaultSdkRetries: false,
              backoff: 'none',
              hasJitter: false,
              hasMaxBackoffCap: true,
              perAttemptTimeoutMs: 5000,
              hasExplicitTimeout: false,
              catchesBroadly: false,
              filtersNonRetryableErrors: true,
              respectsRetryAfter: false,
              hasIdempotencyKey: false,
              mutationsInside: [],
              streamsInside: [],
              ...(varName ? { variableName: varName } : {}),
              snippet: extractSnippet(content, loc.line, stmt.endLine, 6),
            });
          }
          continue;
        }

        const profile = findSdkProfileByConstructor(ctorName, 'python');
        if (!profile) continue;

        let maxRetries: number | null = null;
        let explicitRetryConfig = false;

        if (profile.id === 'boto3-python') {
          const maxAttMatch = argsText.match(/['"]max_attempts['"]\s*:\s*(\d+)/);
          if (maxAttMatch?.[1]) {
            explicitRetryConfig = true;
            maxRetries = Math.max(0, Number(maxAttMatch[1]) - 1);
          }
        } else {
          const mrArg = extractKeywordArg(argsText, 'max_retries');
          if (mrArg && /^\d+$/.test(mrArg)) {
            explicitRetryConfig = true;
            maxRetries = Number(mrArg);
          }
        }

        const timeoutArg =
          extractKeywordArg(argsText, 'timeout') ??
          extractKeywordArg(argsText, 'read_timeout');
        const parsedTimeout = timeoutArg ? parseDurationToMs(timeoutArg, 's') : null;

        const effectiveRetries = maxRetries !== null ? maxRetries : profile.defaultMaxRetries;
        const maxAttempts = effectiveRetries + 1;

        const siteId = `${relPath}:pysdk:${loc.line}:${loc.column}`;
        if (varName) {
          clientBindings[varName] = siteId;
        }

        const constructorRange: ConstructorRange = {
          startOffset: absStart,
          endOffset: absEnd,
          hasOptionsObject: argsText.trim().length > 0,
          rawArgsText: argsText,
        };

        retrySites.push({
          id: siteId,
          file: relPath,
          language: 'python',
          functionName: scope.name,
          functionId: scope.id,
          kind: 'sdk-client',
          library: profile.name,
          sdkProfileId: profile.id,
          line: loc.line,
          endLine: stmt.endLine,
          column: loc.column,
          maxAttempts,
          explicitRetryConfig,
          usesDefaultSdkRetries: !explicitRetryConfig,
          backoff: 'exponential-jitter',
          hasJitter: true,
          hasMaxBackoffCap: true,
          perAttemptTimeoutMs: parsedTimeout ?? profile.defaultTimeoutMs,
          hasExplicitTimeout: timeoutArg !== undefined,
          catchesBroadly: false,
          filtersNonRetryableErrors: true,
          respectsRetryAfter: true,
          hasIdempotencyKey: hasIdempotencySignal(argsText),
          mutationsInside: [],
          streamsInside: [],
          ...(varName ? { variableName: varName } : {}),
          snippet: extractSnippet(content, loc.line, stmt.endLine, 6),
          constructorRange,
        });
      }
    }
  }

  return {
    file: relPath,
    language: 'python',
    content,
    imports,
    functions,
    retrySites,
    streamSpans,
    clientBindings,
  };
}
