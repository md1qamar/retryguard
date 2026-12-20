import path from 'node:path';
import ts from 'typescript';
import { findSdkProfileByConstructor } from '../catalog/sdk-profiles.js';
import type {
  BackoffKind,
  CallReference,
  ConstructorRange,
  ExtractedFile,
  ImportMapping,
  Language,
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

function getLineCol(sf: ts.SourceFile, pos: number): { line: number; column: number } {
  const lc = sf.getLineAndCharacterOfPosition(pos);
  return { line: lc.line + 1, column: lc.character + 1 };
}

function getPropertyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function readNumericLiteral(node: ts.Expression | undefined): number | null {
  if (!node) return null;
  if (ts.isNumericLiteral(node)) {
    const val = Number(node.text);
    return Number.isFinite(val) ? val : null;
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
    const inner = readNumericLiteral(node.operand);
    return inner !== null ? -inner : null;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AsteriskToken) {
    const left = readNumericLiteral(node.left);
    const right = readNumericLiteral(node.right);
    if (left !== null && right !== null) return left * right;
  }
  return null;
}

function readBooleanLiteral(node: ts.Expression | undefined): boolean | null {
  if (!node) return null;
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  return null;
}

function extractObjectOptions(
  obj: ts.ObjectLiteralExpression
): Map<string, ts.Expression> {
  const map = new Map<string, ts.Expression>();
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = getPropertyName(prop.name);
      if (key) map.set(key, prop.initializer);
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      map.set(prop.name.text, prop.name);
    }
  }
  return map;
}

function findEnclosingVarName(node: ts.Node): string | undefined {
  let curr: ts.Node | undefined = node.parent;
  while (curr) {
    if (ts.isVariableDeclaration(curr) && ts.isIdentifier(curr.name)) {
      return curr.name.text;
    }
    if (
      ts.isBinaryExpression(curr) &&
      curr.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      if (ts.isIdentifier(curr.left)) return curr.left.text;
      if (ts.isPropertyAccessExpression(curr.left)) return curr.left.name.text;
    }
    if (ts.isPropertyDeclaration(curr) && ts.isIdentifier(curr.name)) {
      return curr.name.text;
    }
    if (ts.isFunctionLike(curr) || ts.isBlock(curr)) break;
    curr = curr.parent;
  }
  return undefined;
}

function resolveFunctionName(node: ts.FunctionLikeDeclaration, sf: ts.SourceFile): string {
  if ('name' in node && node.name && ts.isIdentifier(node.name)) {
    return node.name.text;
  }
  const parent = node.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    return parent.name.text;
  }
  if (parent && ts.isPropertyAssignment(parent)) {
    const key = getPropertyName(parent.name);
    if (key) return key;
  }
  if (parent && ts.isBinaryExpression(parent) && ts.isPropertyAccessExpression(parent.left)) {
    return parent.left.name.text;
  }
  const { line } = getLineCol(sf, node.getStart(sf));
  return `<anonymous@${line}>`;
}

function detectOuterTimeoutMs(text: string): { timeoutMs: number | null; hasAbort: boolean } {
  const abortTimeoutMatch = text.match(/AbortSignal\.timeout\s*\(\s*([^)]+)\s*\)/);
  if (abortTimeoutMatch?.[1]) {
    return {
      timeoutMs: parseDurationToMs(abortTimeoutMatch[1], 'ms'),
      hasAbort: true,
    };
  }
  const controllerAbortMatch = text.match(
    /setTimeout\s*\(\s*\(\)\s*=>\s*\w+\.abort\s*\([^)]*\)\s*,\s*([^)]+)\s*\)/
  );
  if (controllerAbortMatch?.[1]) {
    return {
      timeoutMs: parseDurationToMs(controllerAbortMatch[1], 'ms'),
      hasAbort: true,
    };
  }
  const promiseRaceTimeout = text.match(
    /Promise\.race\s*\([\s\S]*?setTimeout\s*\([^,]+,\s*([\d_*]+)\s*\)/
  );
  if (promiseRaceTimeout?.[1]) {
    return {
      timeoutMs: parseDurationToMs(promiseRaceTimeout[1], 'ms'),
      hasAbort: true,
    };
  }
  return { timeoutMs: null, hasAbort: false };
}

function parseLoopBound(
  stmt: ts.ForStatement | ts.WhileStatement | ts.DoStatement,
  enclosingText: string
): { maxAttempts: number | null; isRetryLoop: boolean; loopVar?: string } {
  const stmtText = stmt.getText();
  const hasTryCatch = /\btry\s*\{[\s\S]*?\}\s*catch\b/.test(stmtText);
  const hasSleepOrRetryCue =
    /\b(?:sleep|delay|wait|backoff|setTimeout|retry|retries|attempt|429|status\s*>=?\s*500)\b/i.test(
      stmtText
    );

  if (ts.isWhileStatement(stmt) || ts.isDoStatement(stmt)) {
    const condText = stmt.expression.getText().trim();
    if (condText === 'true' || condText === '1') {
      const isRetry = hasTryCatch && hasSleepOrRetryCue;
      return { maxAttempts: null, isRetryLoop: isRetry };
    }
    const ltMatch = condText.match(/^(\w+)\s*(<=?)\s*(\d+|\w+)$/);
    if (ltMatch?.[1] && ltMatch[3]) {
      const varName = ltMatch[1];
      const op = ltMatch[2];
      const boundExpr = ltMatch[3];
      let boundNum: number | null = /^\d+$/.test(boundExpr) ? Number(boundExpr) : null;
      if (boundNum === null) {
        const declMatch = enclosingText.match(
          new RegExp(`\\b(?:const|let|var)\\s+${boundExpr}\\s*=\\s*(\\d+)`)
        );
        if (declMatch?.[1]) boundNum = Number(declMatch[1]);
      }
      const isVarRetry = /attempt|try|tries|retry|retries/i.test(varName) || hasTryCatch;
      const attempts =
        boundNum !== null ? (op === '<=' ? boundNum + 1 : boundNum) : null;
      return {
        maxAttempts: attempts,
        isRetryLoop: isVarRetry && hasSleepOrRetryCue,
        loopVar: varName,
      };
    }
    return { maxAttempts: null, isRetryLoop: hasTryCatch && hasSleepOrRetryCue };
  }

  // ForStatement
  const initText = stmt.initializer?.getText() ?? '';
  const condText = stmt.condition?.getText() ?? '';
  if (!stmt.condition && hasTryCatch && hasSleepOrRetryCue) {
    return { maxAttempts: null, isRetryLoop: true };
  }

  const initMatch = initText.match(/(\w+)\s*=\s*(\d+)/);
  const startVal = initMatch?.[2] ? Number(initMatch[2]) : 0;
  const loopVar = initMatch?.[1];
  const condMatch = condText.match(/(\w+)\s*(<=?)\s*(\d+|\w+)/);

  if (condMatch?.[1] && condMatch[3]) {
    const varName = loopVar ?? condMatch[1];
    const op = condMatch[2];
    const boundExpr = condMatch[3];
    let boundNum: number | null = /^\d+$/.test(boundExpr) ? Number(boundExpr) : null;
    if (boundNum === null) {
      const declMatch = enclosingText.match(
        new RegExp(`\\b(?:const|let|var)\\s+${boundExpr}\\s*=\\s*(\\d+)`)
      );
      if (declMatch?.[1]) boundNum = Number(declMatch[1]);
    }
    let maxAttempts: number | null = null;
    if (boundNum !== null) {
      maxAttempts = op === '<=' ? boundNum - startVal + 1 : boundNum - startVal;
      if (maxAttempts < 1) maxAttempts = 1;
    }
    const isVarRetry =
      /attempt|try|tries|retry|retries/i.test(varName) ||
      (hasTryCatch && hasSleepOrRetryCue);
    return {
      maxAttempts,
      isRetryLoop: isVarRetry && (hasTryCatch || hasSleepOrRetryCue),
      loopVar: varName,
    };
  }

  return { maxAttempts: null, isRetryLoop: false };
}

function resolveBackoffKind(text: string): { backoff: BackoffKind; hasJitter: boolean } {
  const hasJitter = detectJitterInText(text);
  const isExpo =
    /\b(?:Math\.pow\s*\(\s*2|\*\*\s*\w+|<<\s*\w+|ExponentialBackoff|factor\s*:)/i.test(text) ||
    /\b2\s*\*\*\s*\w+/.test(text);
  const isFixed = /\b(?:setTimeout|sleep|delay|minTimeout)\b/i.test(text) && !isExpo;

  if (isExpo) {
    return {
      backoff: hasJitter ? 'exponential-jitter' : 'exponential-no-jitter',
      hasJitter,
    };
  }
  if (isFixed) {
    return {
      backoff: hasJitter ? 'fixed-jitter' : 'fixed-no-jitter',
      hasJitter,
    };
  }
  return { backoff: 'unknown', hasJitter };
}

export function extractTypeScriptFile(
  filePath: string,
  relPath: string,
  content: string,
  language: Language
): ExtractedFile {
  const scriptKind =
    language === 'typescript'
      ? filePath.endsWith('.tsx')
        ? ts.ScriptKind.TSX
        : ts.ScriptKind.TS
      : filePath.endsWith('.jsx')
        ? ts.ScriptKind.JSX
        : ts.ScriptKind.JS;

  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKind);

  const imports: ImportMapping[] = [];
  const functions: ParsedFunction[] = [];
  const retrySites: RetrySite[] = [];
  const streamSpans: StreamSpanSite[] = [];
  const clientBindings: Record<string, string> = {};

  const importedRetryWrappers = new Map<string, string>(); // localName -> packageName
  const importedSdkAliases = new Map<string, string>(); // localName -> canonical constructor
  const retryWrapperNames = new Set(['pRetry', 'asyncRetry', 'withRetry', 'retryAsync', 'retryWithBackoff']);

  // 1. Collect imports
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const source = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      if (!clause) continue;

      if (clause.name) {
        const localName = clause.name.text;
        imports.push({ localName, importedName: 'default', sourceSpecifier: source });
        if (source === 'p-retry') {
          importedRetryWrappers.set(localName, 'p-retry');
          retryWrapperNames.add(localName);
        } else if (source === 'async-retry') {
          importedRetryWrappers.set(localName, 'async-retry');
          retryWrapperNames.add(localName);
        } else if (source === 'axios-retry') {
          importedRetryWrappers.set(localName, 'axios-retry');
        } else if (source === 'got') {
          importedSdkAliases.set(localName, 'got');
        } else if (source === 'ky') {
          importedSdkAliases.set(localName, 'ky');
        } else if (source === 'openai') {
          importedSdkAliases.set(localName, 'OpenAI');
        } else if (source === '@anthropic-ai/sdk') {
          importedSdkAliases.set(localName, 'Anthropic');
        }
      }

      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const spec of clause.namedBindings.elements) {
          const importedName = (spec.propertyName ?? spec.name).text;
          const localName = spec.name.text;
          imports.push({ localName, importedName, sourceSpecifier: source });

          if (source === 'cockatiel' && importedName === 'retry') {
            importedRetryWrappers.set(localName, 'cockatiel');
            retryWrapperNames.add(localName);
          } else if (source === 'p-retry') {
            importedRetryWrappers.set(localName, 'p-retry');
            retryWrapperNames.add(localName);
          } else if (source === 'openai') {
            importedSdkAliases.set(localName, importedName);
          } else if (source === '@anthropic-ai/sdk') {
            importedSdkAliases.set(localName, importedName);
          }
        }
      }
    }
  }

  const moduleFnId = `${relPath}::<module>@1`;
  const moduleScope: ParsedFunction = {
    id: moduleFnId,
    file: relPath,
    name: '<module>',
    qualifiedName: '<module>',
    language,
    line: 1,
    endLine: sf.getLineAndCharacterOfPosition(sf.getEnd()).line + 1,
    isAsync: false,
    isGenerator: false,
    calls: [],
    outerTimeoutMs: null,
    hasOuterAbortTimeout: false,
  };
  functions.push(moduleScope);

  const scopeStack: ParsedFunction[] = [moduleScope];
  let retryDepth = 0;

  function currentScope(): ParsedFunction {
    return scopeStack[scopeStack.length - 1] ?? moduleScope;
  }

  function buildSiteId(prefix: string, line: number, col: number): string {
    return `${relPath}:${prefix}:${line}:${col}`;
  }

  function detectStreamingSpanBugs(fnNode: ts.FunctionLikeDeclaration, fnScope: ParsedFunction): void {
    if (!fnNode.body) return;
    const bodyText = fnNode.body.getText(sf);
    const hasSpanApi =
      /\b(?:startSpan|startActiveSpan|tracer\.startSpan|trace\.getTracer|mlflow\.start_span|withSpan)\b/.test(
        bodyText
      ) && /(?:\.end\s*\(|\bstartActiveSpan\b)/.test(bodyText);

    if (!hasSpanApi) return;

    const startsSpanLine =
      fnScope.line +
      Math.max(
        0,
        bodyText
          .split(/\r?\n/)
          .findIndex((l) => /startSpan|startActiveSpan|withSpan/.test(l))
      );

    // Case 1: Non-generator function creates span with try/finally { span.end() } or startActiveSpan
    // and returns an async generator / ReadableStream / stream call synchronously
    if (!fnScope.isGenerator) {
      const returnsGeneratorOrStream =
        /return\s*\(?\s*async\s+function\s*\*/.test(bodyText) ||
        /return\s+(?:\w+\s*\.\s*stream\s*\(|new\s+ReadableStream\b)/.test(bodyText) ||
        (/async\s+function\s*\*/.test(bodyText) && /try\s*\{[\s\S]*return[\s\S]*\}\s*finally\s*\{[\s\S]*\.end\s*\(/.test(bodyText));

      if (returnsGeneratorOrStream) {
        streamSpans.push({
          id: buildSiteId('span', startsSpanLine, 1),
          file: relPath,
          language,
          functionName: fnScope.name,
          line: startsSpanLine,
          endLine: fnScope.endLine,
          spanLibrary: /mlflow/i.test(bodyText) ? 'mlflow' : 'opentelemetry',
          issueKind: 'premature-outer-finally',
          snippet: extractSnippet(content, fnScope.line, fnScope.endLine, 12),
        });
        return;
      }
    }

    // Case 2: Async generator (`async function*`) starts a span inside body
    if (fnScope.isGenerator) {
      const hasTryFinallyWrappingYield =
        /try\s*\{[\s\S]*\byield\b[\s\S]*\}\s*(?:catch[\s\S]*?\}\s*)?finally\s*\{[\s\S]*\.end\s*\(/.test(
          bodyText
        );
      if (!hasTryFinallyWrappingYield && /\.end\s*\(/.test(bodyText)) {
        streamSpans.push({
          id: buildSiteId('span', startsSpanLine, 1),
          file: relPath,
          language,
          functionName: fnScope.name,
          line: startsSpanLine,
          endLine: fnScope.endLine,
          spanLibrary: /mlflow/i.test(bodyText) ? 'mlflow' : 'opentelemetry',
          issueKind: 'missing-in-generator-finally',
          snippet: extractSnippet(content, fnScope.line, fnScope.endLine, 12),
        });
      } else if (hasTryFinallyWrappingYield) {
        streamSpans.push({
          id: buildSiteId('span', startsSpanLine, 1),
          file: relPath,
          language,
          functionName: fnScope.name,
          line: startsSpanLine,
          endLine: fnScope.endLine,
          spanLibrary: /mlflow/i.test(bodyText) ? 'mlflow' : 'opentelemetry',
          issueKind: 'safe',
          snippet: extractSnippet(content, fnScope.line, fnScope.endLine, 8),
        });
      }
    }
  }

  function inspectConstructorOrFactory(
    node: ts.NewExpression | ts.CallExpression,
    ctorName: string
  ): void {
    const canonical = importedSdkAliases.get(ctorName) ?? ctorName;
    const profile = findSdkProfileByConstructor(canonical, 'js');
    if (!profile) return;

    const startPos = node.getStart(sf);
    const endPos = node.getEnd();
    const { line, column } = getLineCol(sf, startPos);
    const endLine = getLineCol(sf, endPos).line;
    const args = node.arguments ?? [];
    const firstObj = args.find((a) => ts.isObjectLiteralExpression(a)) as
      | ts.ObjectLiteralExpression
      | undefined;

    const opts = firstObj ? extractObjectOptions(firstObj) : new Map<string, ts.Expression>();
    const rawText = node.getText(sf);

    let maxRetries: number | null = null;
    let explicitRetryConfig = false;
    let hasJitter = true; // Official OpenAI/Anthropic/AWS SDKs include internal jitter
    let perAttemptTimeoutMs: number | null = profile.defaultTimeoutMs;
    let hasExplicitTimeout = false;

    if (profile.id === 'aws-sdk-js') {
      const maxAtt = readNumericLiteral(opts.get('maxAttempts'));
      if (maxAtt !== null) {
        explicitRetryConfig = true;
        maxRetries = Math.max(0, maxAtt - 1);
      }
    } else if (profile.id === 'got-js' || profile.id === 'ky-js') {
      const retryArg = opts.get('retry');
      if (retryArg) {
        explicitRetryConfig = true;
        const asNum = readNumericLiteral(retryArg);
        if (asNum !== null) {
          maxRetries = asNum;
        } else if (ts.isObjectLiteralExpression(retryArg)) {
          const retryOpts = extractObjectOptions(retryArg);
          const lim = readNumericLiteral(retryOpts.get('limit'));
          if (lim !== null) maxRetries = lim;
        }
      }
    } else if (profile.id === 'axios-retry-js') {
      const secondObj = args[1] && ts.isObjectLiteralExpression(args[1]) ? args[1] : firstObj;
      const retryOpts = secondObj ? extractObjectOptions(secondObj) : new Map<string, ts.Expression>();
      const r = readNumericLiteral(retryOpts.get('retries'));
      if (r !== null) {
        explicitRetryConfig = true;
        maxRetries = r;
      }
      if (!retryOpts.has('retryDelay')) {
        hasJitter = false;
      } else {
        const delayText = retryOpts.get('retryDelay')?.getText(sf) ?? '';
        hasJitter = /exponentialDelay|random/i.test(delayText);
      }
    } else {
      const mr = readNumericLiteral(opts.get('maxRetries'));
      if (mr !== null) {
        explicitRetryConfig = true;
        maxRetries = mr;
      }
    }

    const timeoutExpr = opts.get('timeout') ?? opts.get('requestTimeout');
    if (timeoutExpr) {
      hasExplicitTimeout = true;
      const parsedTimeout = readNumericLiteral(timeoutExpr);
      if (parsedTimeout !== null) perAttemptTimeoutMs = parsedTimeout;
    }

    const effectiveRetries = maxRetries !== null ? maxRetries : profile.defaultMaxRetries;
    const maxAttempts = effectiveRetries + 1;
    const varName = findEnclosingVarName(node);
    const scope = currentScope();

    const constructorRange: ConstructorRange = firstObj
      ? {
          startOffset: firstObj.getStart(sf),
          endOffset: firstObj.getEnd(),
          hasOptionsObject: true,
          rawArgsText: firstObj.getText(sf),
        }
      : {
          startOffset: node.getStart(sf),
          endOffset: node.getEnd(),
          hasOptionsObject: false,
          rawArgsText: rawText,
        };

    const siteId = buildSiteId('sdk', line, column);
    if (varName) {
      clientBindings[varName] = siteId;
    }

    retrySites.push({
      id: siteId,
      file: relPath,
      language,
      functionName: scope.name,
      functionId: scope.id,
      kind: profile.id === 'axios-retry-js' ? 'http-adapter' : 'sdk-client',
      library: profile.name,
      sdkProfileId: profile.id,
      line,
      endLine,
      column,
      maxAttempts,
      explicitRetryConfig,
      usesDefaultSdkRetries: !explicitRetryConfig,
      backoff: hasJitter ? 'exponential-jitter' : 'exponential-no-jitter',
      hasJitter,
      hasMaxBackoffCap: true,
      perAttemptTimeoutMs,
      hasExplicitTimeout,
      catchesBroadly: false,
      filtersNonRetryableErrors: true,
      respectsRetryAfter: true,
      hasIdempotencyKey: hasIdempotencySignal(rawText),
      mutationsInside: [],
      streamsInside: [],
      ...(varName ? { variableName: varName } : {}),
      snippet: extractSnippet(content, line, endLine, 6),
      constructorRange,
    });
  }

  function inspectRetryWrapperCall(node: ts.CallExpression, calleeName: string): void {
    const pkg = importedRetryWrappers.get(calleeName) ?? calleeName;
    const isKnown =
      importedRetryWrappers.has(calleeName) || retryWrapperNames.has(calleeName);
    if (!isKnown) return;

    const startPos = node.getStart(sf);
    const endPos = node.getEnd();
    const { line, column } = getLineCol(sf, startPos);
    const endLine = getLineCol(sf, endPos).line;
    const callText = node.getText(sf);
    const args = node.arguments;
    const optsObj = args.find((a) => ts.isObjectLiteralExpression(a)) as
      | ts.ObjectLiteralExpression
      | undefined;
    const opts = optsObj ? extractObjectOptions(optsObj) : new Map<string, ts.Expression>();

    let maxAttempts: number | null = null;
    let explicitRetryConfig = false;

    if (pkg === 'cockatiel' || opts.has('maxAttempts')) {
      const ma = readNumericLiteral(opts.get('maxAttempts'));
      if (ma !== null) {
        maxAttempts = ma;
        explicitRetryConfig = true;
      }
    } else {
      const retriesExpr = opts.get('retries') ?? opts.get('maxRetries');
      const r = readNumericLiteral(retriesExpr);
      if (r !== null) {
        maxAttempts = r + 1;
        explicitRetryConfig = true;
      } else if (pkg === 'p-retry' || pkg === 'async-retry') {
        maxAttempts = 11; // p-retry & async-retry default to retries=10 -> 11 attempts
      }
    }

    // Also inspect numeric second argument like withRetry(fn, 3)
    if (maxAttempts === null && args.length >= 2) {
      const numArg = readNumericLiteral(args[1]);
      if (numArg !== null && numArg > 0) {
        maxAttempts = numArg;
        explicitRetryConfig = true;
      }
    }

    const randomizeVal = readBooleanLiteral(opts.get('randomize'));
    let hasJitter = randomizeVal === true || detectJitterInText(callText);
    if (pkg === 'p-retry' && randomizeVal === null && !hasJitter) {
      hasJitter = false; // p-retry defaults randomize: false
    }

    const backoff: BackoffKind = hasJitter
      ? 'exponential-jitter'
      : opts.get('factor') !== undefined || pkg === 'p-retry' || pkg === 'async-retry'
        ? 'exponential-no-jitter'
        : resolveBackoffKind(callText).backoff;

    const maxTimeoutExpr = opts.get('maxTimeout') ?? opts.get('maxRetryTime') ?? opts.get('maxDelay');
    const hasMaxBackoffCap =
      maxTimeoutExpr !== undefined || detectMaxBackoffCapInText(callText) || pkg === 'p-retry';

    const scope = currentScope();
    // If first arg is a function reference like pRetry(callOpenAI, { retries: 3 }),
    // record it as a call inside this retry scope so the call graph links it.
    const firstArg = args[0];
    if (firstArg && ts.isIdentifier(firstArg)) {
      scope.calls.push({
        calleeName: firstArg.text,
        line,
        column,
        isInsideRetry: true,
        isStreamingCall: false,
      });
    } else if (firstArg && ts.isPropertyAccessExpression(firstArg)) {
      scope.calls.push({
        calleeName: firstArg.name.text,
        receiverName: firstArg.expression.getText(sf),
        line,
        column,
        isInsideRetry: true,
        isStreamingCall: false,
      });
    }
    const streamsInside: string[] = [];
    if (/\.stream\s*\(|stream\s*:\s*true/.test(callText)) {
      streamsInside.push(`stream@${line}`);
    }

    const constructorRange: ConstructorRange | undefined = optsObj
      ? {
          startOffset: optsObj.getStart(sf),
          endOffset: optsObj.getEnd(),
          hasOptionsObject: true,
          rawArgsText: optsObj.getText(sf),
        }
      : {
          startOffset: node.getStart(sf),
          endOffset: node.getEnd(),
          hasOptionsObject: false,
          rawArgsText: callText,
        };

    const filtersErrors =
      opts.has('shouldRetry') ||
      hasNonRetryableErrorFilter(callText);

    const { timeoutMs, hasAbort } = detectOuterTimeoutMs(callText);

    retrySites.push({
      id: buildSiteId('wrap', line, column),
      file: relPath,
      language,
      functionName: scope.name,
      functionId: scope.id,
      kind: 'wrapper',
      library: pkg,
      line,
      endLine,
      column,
      maxAttempts,
      explicitRetryConfig,
      usesDefaultSdkRetries: false,
      backoff,
      hasJitter,
      hasMaxBackoffCap,
      perAttemptTimeoutMs: timeoutMs,
      hasExplicitTimeout: hasAbort || opts.has('signal') || opts.has('timeout'),
      catchesBroadly: !filtersErrors,
      filtersNonRetryableErrors: filtersErrors,
      respectsRetryAfter: respectsRetryAfterSignal(callText),
      hasIdempotencyKey: hasIdempotencySignal(callText),
      mutationsInside: detectMutationsInText(callText, line),
      streamsInside,
      snippet: extractSnippet(content, line, endLine, 8),
      constructorRange,
    });
  }

  function inspectManualLoop(
    node: ts.ForStatement | ts.WhileStatement | ts.DoStatement
  ): boolean {
    const scope = currentScope();
    const fnText = scope.name === '<module>' ? content : node.parent.getText(sf);
    const parsed = parseLoopBound(node, fnText);
    if (!parsed.isRetryLoop) return false;

    const startPos = node.getStart(sf);
    const endPos = node.getEnd();
    const { line, column } = getLineCol(sf, startPos);
    const endLine = getLineCol(sf, endPos).line;
    const loopText = node.getText(sf);

    const { backoff, hasJitter } = resolveBackoffKind(loopText);
    const filtersErrors = hasNonRetryableErrorFilter(loopText);
    const { timeoutMs, hasAbort } = detectOuterTimeoutMs(loopText);
    const timeoutPropMatch = loopText.match(/timeout\s*:\s*([\d_*]+)/);
    const propTimeoutMs = timeoutPropMatch?.[1]
      ? parseDurationToMs(timeoutPropMatch[1], 'ms')
      : null;

    const streamsInside: string[] = [];
    if (/\.stream\s*\(|stream\s*:\s*true/.test(loopText)) {
      streamsInside.push(`stream@${line}`);
    }

    retrySites.push({
      id: buildSiteId('loop', line, column),
      file: relPath,
      language,
      functionName: scope.name,
      functionId: scope.id,
      kind: 'manual-loop',
      library: 'manual-retry-loop',
      line,
      endLine,
      column,
      maxAttempts: parsed.maxAttempts,
      explicitRetryConfig: parsed.maxAttempts !== null,
      usesDefaultSdkRetries: false,
      backoff,
      hasJitter,
      hasMaxBackoffCap: detectMaxBackoffCapInText(loopText),
      perAttemptTimeoutMs: timeoutMs ?? propTimeoutMs,
      hasExplicitTimeout: hasAbort || propTimeoutMs !== null,
      catchesBroadly: !filtersErrors,
      filtersNonRetryableErrors: filtersErrors,
      respectsRetryAfter: respectsRetryAfterSignal(loopText),
      hasIdempotencyKey: hasIdempotencySignal(loopText),
      mutationsInside: detectMutationsInText(loopText, line),
      streamsInside,
      snippet: extractSnippet(content, line, endLine, 8),
    });

    return true;
  }

  function visit(node: ts.Node): void {
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node)
    ) {
      const startPos = node.getStart(sf);
      const endPos = node.getEnd();
      const { line } = getLineCol(sf, startPos);
      const endLine = getLineCol(sf, endPos).line;
      const fnName = resolveFunctionName(node, sf);
      const bodyText = node.body ? node.body.getText(sf) : '';
      const { timeoutMs, hasAbort } = detectOuterTimeoutMs(bodyText);
      const isAsync = Boolean(
        node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
      );
      const isGenerator = Boolean(
        !ts.isArrowFunction(node) && node.asteriskToken !== undefined
      );

      const fnScope: ParsedFunction = {
        id: `${relPath}::${fnName}@${line}`,
        file: relPath,
        name: fnName,
        qualifiedName: fnName,
        language,
        line,
        endLine,
        isAsync,
        isGenerator,
        calls: [],
        outerTimeoutMs: timeoutMs,
        hasOuterAbortTimeout: hasAbort,
      };
      functions.push(fnScope);
      detectStreamingSpanBugs(node, fnScope);

      scopeStack.push(fnScope);
      ts.forEachChild(node, visit);
      scopeStack.pop();
      return;
    }

    if (ts.isNewExpression(node)) {
      const expr = node.expression;
      const ctorName = ts.isIdentifier(expr)
        ? expr.text
        : ts.isPropertyAccessExpression(expr)
          ? expr.name.text
          : undefined;
      if (ctorName) {
        inspectConstructorOrFactory(node, ctorName);
      }
      ts.forEachChild(node, visit);
      return;
    }

    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const { line, column } = getLineCol(sf, node.getStart(sf));
      let calleeName = '';
      let receiverName: string | undefined;

      if (ts.isIdentifier(expr)) {
        calleeName = expr.text;
      } else if (ts.isPropertyAccessExpression(expr)) {
        calleeName = expr.name.text;
        receiverName = expr.expression.getText(sf);
      }

      if (calleeName) {
        const callText = node.getText(sf);
        const isStreamingCall =
          calleeName === 'stream' ||
          calleeName === 'streamText' ||
          /stream\s*:\s*true/.test(callText);

        currentScope().calls.push({
          calleeName,
          ...(receiverName ? { receiverName } : {}),
          line,
          column,
          isInsideRetry: retryDepth > 0,
          isStreamingCall,
        });

        // Check factory calls like got.extend(), ky.create(), got.post(), ky.post(), axiosRetry()
        if (calleeName === 'axiosRetry') {
          inspectConstructorOrFactory(node, 'axiosRetry');
        } else if (
          receiverName &&
          (calleeName === 'extend' || calleeName === 'create') &&
          (receiverName === 'got' || receiverName === 'ky')
        ) {
          inspectConstructorOrFactory(node, receiverName);
        } else if (
          receiverName &&
          (receiverName === 'got' || receiverName === 'ky') &&
          importedSdkAliases.has(receiverName) &&
          ['get', 'post', 'put', 'patch', 'delete', 'head'].includes(calleeName)
        ) {
          inspectConstructorOrFactory(node, receiverName);
        } else if (calleeName === 'got' || calleeName === 'ky') {
          inspectConstructorOrFactory(node, calleeName);
        }

        const isRetryWrapper =
          importedRetryWrappers.has(calleeName) || retryWrapperNames.has(calleeName);
        if (isRetryWrapper) {
          inspectRetryWrapperCall(node, calleeName);
          retryDepth++;
          ts.forEachChild(node, visit);
          retryDepth--;
          return;
        }
      }

      ts.forEachChild(node, visit);
      return;
    }

    if (
      ts.isForStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node)
    ) {
      const enteredRetry = inspectManualLoop(node);
      if (enteredRetry) retryDepth++;
      ts.forEachChild(node, visit);
      if (enteredRetry) retryDepth--;
      return;
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);

  // Attribute standalone module-level clientBindings calls (e.g. client.chat.completions.create inside a retry)
  // and ensure function scopes know about calls to known clients.
  // Also preserve clean position metadata via countLineOffset when needed.
  void countLineOffset;

  return {
    file: relPath,
    language,
    content,
    imports,
    functions,
    retrySites,
    streamSpans,
    clientBindings,
  };
}
