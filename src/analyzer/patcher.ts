import fs from 'node:fs';
import path from 'node:path';
import type { PatchHunk, RetrySite } from '../types.js';

export function buildDisableInnerRetryPatch(site: RetrySite): PatchHunk | undefined {
  if (!site.constructorRange || !site.usesDefaultSdkRetries) return undefined;
  const { startOffset, endOffset, hasOptionsObject, rawArgsText } = site.constructorRange;

  if (site.language === 'python') {
    if (site.sdkProfileId === 'boto3-python') return undefined;
    const openParenRel = rawArgsText.trim().length === 0 ? -1 : 0;
    void openParenRel;
    if (!hasOptionsObject) {
      // rawArgsText is empty inside `OpenAI()`
      return {
        file: site.file,
        line: site.line,
        ruleId: 'RG001',
        description: `Disable built-in retries on inner ${site.library} client (max_retries=0)`,
        before: site.snippet.split('\n')[0]?.replace(/^\d+:\s*/, '') ?? `${site.library}()`,
        after: 'OpenAI(max_retries=0)',
        startOffset: endOffset - 1,
        endOffset: endOffset - 1,
        replacement: 'max_retries=0',
      };
    }

    // Insert `max_retries=0, ` right after the opening '(' of the constructor call
    const insertPos = endOffset - 1 - rawArgsText.length;
    if (insertPos < startOffset) return undefined;
    return {
      file: site.file,
      line: site.line,
      ruleId: 'RG001',
      description: `Disable built-in retries on inner ${site.library} client (max_retries=0)`,
      before: rawArgsText.trim(),
      after: `max_retries=0, ${rawArgsText.trim()}`,
      startOffset: insertPos,
      endOffset: insertPos,
      replacement: 'max_retries=0, ',
    };
  }

  // TypeScript / JavaScript
  let optionSnippet = 'maxRetries: 0';
  if (site.sdkProfileId === 'aws-sdk-js') optionSnippet = 'maxAttempts: 1';
  else if (site.sdkProfileId === 'got-js' || site.sdkProfileId === 'ky-js') {
    optionSnippet = 'retry: { limit: 0 }';
  } else if (site.sdkProfileId === 'axios-retry-js') {
    optionSnippet = 'retries: 0';
  }

  if (!hasOptionsObject) {
    // e.g. `new OpenAI()` -> insert `{ maxRetries: 0 }` before closing `)`
    if (!rawArgsText.endsWith(')')) return undefined;
    const beforeClose = endOffset - 1;
    return {
      file: site.file,
      line: site.line,
      ruleId: 'RG001',
      description: `Disable built-in retries on inner ${site.library} client (${optionSnippet})`,
      before: rawArgsText,
      after: rawArgsText.slice(0, -1) + `{ ${optionSnippet} })`,
      startOffset: beforeClose,
      endOffset: beforeClose,
      replacement: `{ ${optionSnippet} }`,
    };
  }

  // hasOptionsObject: `startOffset..endOffset` is `{ ... }`
  const inner = rawArgsText.slice(1, -1).trim();
  if (inner.length === 0) {
    return {
      file: site.file,
      line: site.line,
      ruleId: 'RG001',
      description: `Disable built-in retries on inner ${site.library} client (${optionSnippet})`,
      before: rawArgsText,
      after: `{ ${optionSnippet} }`,
      startOffset,
      endOffset,
      replacement: `{ ${optionSnippet} }`,
    };
  }

  const afterOpenBrace = startOffset + 1;
  return {
    file: site.file,
    line: site.line,
    ruleId: 'RG001',
    description: `Disable built-in retries on inner ${site.library} client (${optionSnippet})`,
    before: rawArgsText,
    after: `{ ${optionSnippet}, ${inner} }`,
    startOffset: afterOpenBrace,
    endOffset: afterOpenBrace,
    replacement: ` ${optionSnippet},`,
  };
}

export function buildJitterPatch(site: RetrySite): PatchHunk | undefined {
  if (site.hasJitter) return undefined;
  if (site.library === 'p-retry' && site.constructorRange?.hasOptionsObject) {
    const { startOffset, rawArgsText } = site.constructorRange;
    const inner = rawArgsText.slice(1, -1).trim();
    if (inner.length === 0) return undefined;
    const afterOpenBrace = startOffset + 1;
    return {
      file: site.file,
      line: site.line,
      ruleId: 'RG004',
      description: 'Enable randomized jitter on p-retry (randomize: true)',
      before: rawArgsText,
      after: `{ randomize: true, ${inner} }`,
      startOffset: afterOpenBrace,
      endOffset: afterOpenBrace,
      replacement: ' randomize: true,',
    };
  }
  return undefined;
}

export interface AppliedPatchResult {
  filesModified: string[];
  patchesApplied: number;
  diffs: Array<{ file: string; diff: string }>;
}

export function previewOrApplyPatches(
  targetDir: string,
  patches: PatchHunk[],
  apply: boolean
): AppliedPatchResult {
  const resolvedRoot = path.resolve(targetDir);
  const rootIsFile = fs.statSync(resolvedRoot).isFile();

  const byFile = new Map<string, PatchHunk[]>();
  for (const p of patches) {
    const list = byFile.get(p.file) ?? [];
    list.push(p);
    byFile.set(p.file, list);
  }

  const filesModified: string[] = [];
  const diffs: Array<{ file: string; diff: string }> = [];
  let patchesApplied = 0;

  for (const [relFile, filePatches] of byFile.entries()) {
    const absPath = rootIsFile ? resolvedRoot : path.join(resolvedRoot, relFile);
    if (!fs.existsSync(absPath)) continue;
    const original = fs.readFileSync(absPath, 'utf8');

    // Deduplicate identical offset edits and sort descending by startOffset
    const dedup = new Map<string, PatchHunk>();
    for (const p of filePatches) {
      dedup.set(`${p.startOffset}:${p.endOffset}`, p);
    }
    const sorted = [...dedup.values()].sort((a, b) => b.startOffset - a.startOffset);

    let updated = original;
    let lastStart = Number.POSITIVE_INFINITY;
    let appliedHere = 0;

    for (const hunk of sorted) {
      if (hunk.endOffset > lastStart) continue; // skip overlapping hunk
      if (hunk.startOffset < 0 || hunk.endOffset > updated.length) continue;
      updated =
        updated.slice(0, hunk.startOffset) +
        hunk.replacement +
        updated.slice(hunk.endOffset);
      lastStart = hunk.startOffset;
      appliedHere++;
    }

    if (updated !== original && appliedHere > 0) {
      patchesApplied += appliedHere;
      filesModified.push(relFile);
      diffs.push({
        file: relFile,
        diff: formatLineDiff(relFile, original, updated),
      });
      if (apply) {
        fs.writeFileSync(absPath, updated, 'utf8');
      }
    }
  }

  return {
    filesModified,
    patchesApplied,
    diffs,
  };
}

export function formatLineDiff(file: string, before: string, after: string): string {
  const beforeLines = before.split(/\r?\n/);
  const afterLines = after.split(/\r?\n/);
  const out: string[] = [`--- a/${file}`, `+++ b/${file}`];

  const maxLen = Math.max(beforeLines.length, afterLines.length);
  let i = 0;
  while (i < maxLen) {
    const b = beforeLines[i];
    const a = afterLines[i];
    if (b === a) {
      i++;
      continue;
    }
    const start = Math.max(0, i - 1);
    const chunkBefore: string[] = [];
    const chunkAfter: string[] = [];
    if (start < i && beforeLines[start] !== undefined) {
      out.push(`@@ -${start + 1} +${start + 1} @@`);
      out.push(` ${beforeLines[start]}`);
    } else {
      out.push(`@@ -${i + 1} +${i + 1} @@`);
    }
    while (i < maxLen && beforeLines[i] !== afterLines[i]) {
      if (beforeLines[i] !== undefined) chunkBefore.push(`-${beforeLines[i]}`);
      if (afterLines[i] !== undefined) chunkAfter.push(`+${afterLines[i]}`);
      i++;
    }
    out.push(...chunkBefore, ...chunkAfter);
    if (i < beforeLines.length && beforeLines[i] !== undefined) {
      out.push(` ${beforeLines[i]}`);
    }
  }

  return out.join('\n');
}
