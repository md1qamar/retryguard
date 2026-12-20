import path from 'node:path';
import type {
  AmplificationChain,
  AmplificationNode,
  ExtractedFile,
  ParsedFunction,
  RetrySite,
} from '../types.js';

export interface CallGraphContext {
  filesByRel: Map<string, ExtractedFile>;
  fnById: Map<string, ParsedFunction>;
  retrySiteById: Map<string, RetrySite>;
  chains: AmplificationChain[];
  chainByRootSiteId: Map<string, AmplificationChain[]>;
}

function resolveImportPath(
  fromFileRel: string,
  specifier: string,
  knownFiles: Set<string>
): string | undefined {
  const fromDir = path.posix.dirname(fromFileRel.replace(/\\/g, '/'));

  // TS / JS relative import
  if (specifier.startsWith('.')) {
    const stripped = specifier.replace(/\.(js|mjs|cjs|jsx|ts|tsx)$/i, '');
    const base = path.posix.normalize(path.posix.join(fromDir, stripped));
    const candidates = [
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.mts`,
      `${base}.js`,
      `${base}.mjs`,
      `${base}/index.ts`,
      `${base}/index.js`,
      `${base}.py`,
    ];
    for (const c of candidates) {
      if (knownFiles.has(c)) return c;
    }
  }

  // Python module import (e.g. `pkg.helper` or `helper`)
  const pyDots = specifier.replace(/^\.+/, '').replace(/\./g, '/');
  if (pyDots) {
    const pyCandidates = [
      path.posix.normalize(path.posix.join(fromDir, `${pyDots}.py`)),
      `${pyDots}.py`,
      `${pyDots}/__init__.py`,
    ];
    for (const c of pyCandidates) {
      if (knownFiles.has(c)) return c;
    }
  }

  return undefined;
}

function toNode(site: RetrySite): AmplificationNode {
  return {
    label: `${site.functionName} (${site.library})`,
    file: site.file,
    line: site.line,
    kind: site.kind,
    attempts: site.maxAttempts,
    timeoutMs: site.perAttemptTimeoutMs,
    library: site.library,
  };
}

function resolveReceiverBinding(
  receiverName: string | undefined,
  file: ExtractedFile,
  filesByRel: Map<string, ExtractedFile>
): string | undefined {
  if (!receiverName) return undefined;
  const parts = receiverName.split('.').filter((p) => p !== 'this' && p !== 'self' && p !== 'cls');
  const rootVar = parts[0];
  if (!rootVar) return undefined;

  if (file.clientBindings[rootVar]) {
    return file.clientBindings[rootVar];
  }

  for (const imp of file.imports) {
    if (imp.localName === rootVar && imp.resolvedFile) {
      const targetFile = filesByRel.get(imp.resolvedFile);
      if (targetFile?.clientBindings[imp.importedName]) {
        return targetFile.clientBindings[imp.importedName];
      }
    }
  }

  return undefined;
}

export function buildCallGraphAndChains(extractedFiles: ExtractedFile[]): CallGraphContext {
  const filesByRel = new Map<string, ExtractedFile>();
  const knownFiles = new Set<string>();
  const fnById = new Map<string, ParsedFunction>();
  const fnsByFile = new Map<string, ParsedFunction[]>();
  const fnByFileAndName = new Map<string, ParsedFunction[]>();
  const retrySiteById = new Map<string, RetrySite>();
  const retrySitesByFnId = new Map<string, RetrySite[]>();

  for (const ef of extractedFiles) {
    const norm = ef.file.replace(/\\/g, '/');
    ef.file = norm;
    filesByRel.set(norm, ef);
    knownFiles.add(norm);

    fnsByFile.set(norm, ef.functions);
    for (const fn of ef.functions) {
      fnById.set(fn.id, fn);
      const key = `${norm}::${fn.name}`;
      const list = fnByFileAndName.get(key) ?? [];
      list.push(fn);
      fnByFileAndName.set(key, list);
    }

    for (const rs of ef.retrySites) {
      retrySiteById.set(rs.id, rs);
      const list = retrySitesByFnId.get(rs.functionId) ?? [];
      list.push(rs);
      retrySitesByFnId.set(rs.functionId, list);
    }
  }

  // Resolve imports
  for (const ef of extractedFiles) {
    for (const imp of ef.imports) {
      const resolved = resolveImportPath(ef.file, imp.sourceSpecifier, knownFiles);
      if (resolved) imp.resolvedFile = resolved;
    }
  }

  function resolveCalleeFunctions(
    callerFile: ExtractedFile,
    calleeName: string,
    receiverName?: string
  ): ParsedFunction[] {
    const results: ParsedFunction[] = [];

    // 1. Imported function resolution
    if (!receiverName) {
      for (const imp of callerFile.imports) {
        if (imp.localName === calleeName && imp.resolvedFile) {
          const importedName = imp.importedName === 'default' ? calleeName : imp.importedName;
          const matches = fnByFileAndName.get(`${imp.resolvedFile}::${importedName}`) ?? [];
          results.push(...matches);
        }
      }
    } else {
      const rootRecv = receiverName.split('.')[0];
      for (const imp of callerFile.imports) {
        if (imp.localName === rootRecv && imp.resolvedFile) {
          const matches = fnByFileAndName.get(`${imp.resolvedFile}::${calleeName}`) ?? [];
          results.push(...matches);
        }
      }
    }

    // 2. Same-file resolution
    const localMatches = fnByFileAndName.get(`${callerFile.file}::${calleeName}`) ?? [];
    for (const fn of localMatches) {
      if (fn.name !== '<module>') results.push(fn);
    }

    return results;
  }

  const allChains: AmplificationChain[] = [];
  const chainByRootSiteId = new Map<string, AmplificationChain[]>();
  const seenChainKeys = new Set<string>();

  function recordChain(rootSite: RetrySite, nodes: AmplificationNode[], hasCycle: boolean, outerTimeoutMs: number | null): void {
    const isCompound = nodes.length > 1;
    if (!isCompound && !hasCycle) return;

    const key = `${rootSite.id}=>${nodes.map((n) => `${n.file}:${n.line}:${n.library}`).join('|')}`;
    if (seenChainKeys.has(key)) return;
    seenChainKeys.add(key);

    let effectiveAttempts: number | null = 1;
    for (const node of nodes) {
      if (node.attempts === null) {
        effectiveAttempts = null;
        break;
      }
      effectiveAttempts *= node.attempts;
    }

    // Compute worst-case wall clock ms using innermost attempt timeout (or outer timeout if specified)
    const leafTimeout = [...nodes].reverse().find((n) => n.timeoutMs !== null)?.timeoutMs ?? null;
    const worstCaseWallClockMs =
      effectiveAttempts !== null && leafTimeout !== null
        ? effectiveAttempts * leafTimeout
        : null;

    const timeoutInversion =
      outerTimeoutMs !== null &&
      worstCaseWallClockMs !== null &&
      outerTimeoutMs < worstCaseWallClockMs &&
      nodes.length >= 2;

    const chain: AmplificationChain = {
      id: `chain-${allChains.length + 1}`,
      rootFunction: rootSite.functionName,
      rootFile: rootSite.file,
      rootLine: rootSite.line,
      nodes,
      effectiveAttempts,
      isCompound,
      hasCycle,
      worstCaseWallClockMs,
      outerTimeoutMs,
      timeoutInversion,
      estimatedBlastMultiplier: effectiveAttempts ?? 10,
    };

    allChains.push(chain);
    const list = chainByRootSiteId.get(rootSite.id) ?? [];
    list.push(chain);
    chainByRootSiteId.set(rootSite.id, list);
  }

  for (const ef of extractedFiles) {
    for (const site of ef.retrySites) {
      if (site.kind === 'sdk-client' || site.kind === 'http-adapter') continue;

      const rootFn = fnById.get(site.functionId);
      if (!rootFn) continue;

      const rootNode = toNode(site);
      const visitedFns = new Set<string>([rootFn.id]);

      function dfs(
        currentFn: ParsedFunction,
        currentSite: RetrySite,
        accNodes: AmplificationNode[],
        lineMin: number,
        lineMax: number
      ): void {
        const currentFile = filesByRel.get(currentFn.file);
        if (!currentFile) return;

        let extended = false;

        // 1. Check inner SDK / retry sites inside the same function OR lexically enclosed callbacks within [lineMin, lineMax]
        const enclosedFns = (fnsByFile.get(currentFn.file) ?? []).filter(
          (f) =>
            f.id !== currentFn.id &&
            f.name !== '<module>' &&
            f.line >= lineMin &&
            f.endLine <= lineMax
        );
        const scopeFns = [currentFn, ...enclosedFns];

        for (const sfNode of scopeFns) {
          const sameFnSites = retrySitesByFnId.get(sfNode.id) ?? [];
          for (const innerSite of sameFnSites) {
            if (innerSite.id === currentSite.id) continue;
            if (innerSite.line >= lineMin && innerSite.line <= lineMax) {
              if (innerSite.maxAttempts !== null && innerSite.maxAttempts <= 1) continue;
              const nextNodes = [...accNodes, toNode(innerSite)];
              extended = true;
              if (innerSite.kind === 'sdk-client' || innerSite.kind === 'http-adapter') {
                recordChain(site, nextNodes, false, rootFn?.outerTimeoutMs ?? null);
              } else {
                dfs(sfNode, innerSite, nextNodes, innerSite.line, innerSite.endLine);
              }
            }
          }
        }

        // 2. Check bound SDK clients & function calls across currentFn + enclosed callback scopes within [lineMin, lineMax]
        const seenBoundSiteIds = new Set<string>();
        const allCallsInRange = scopeFns.flatMap((sfNode) => sfNode.calls);
        for (const call of allCallsInRange) {
          if (call.line < lineMin || call.line > lineMax) continue;

          const boundSiteId = resolveReceiverBinding(call.receiverName, currentFile, filesByRel);
          if (boundSiteId && !seenBoundSiteIds.has(boundSiteId)) {
            seenBoundSiteIds.add(boundSiteId);
            const sdkSite = retrySiteById.get(boundSiteId);
            if (sdkSite && (sdkSite.maxAttempts === null || sdkSite.maxAttempts > 1)) {
              const alreadyInChain = accNodes.some(
                (n) => n.file === sdkSite.file && n.line === sdkSite.line
              );
              if (!alreadyInChain) {
                extended = true;
                recordChain(
                  site,
                  [...accNodes, toNode(sdkSite)],
                  false,
                  rootFn?.outerTimeoutMs ?? null
                );
              }
            }
          }

          // 3. Follow cross-function calls
          const callees = resolveCalleeFunctions(currentFile, call.calleeName, call.receiverName);
          for (const calleeFn of callees) {
            if (visitedFns.has(calleeFn.id)) {
              // Recursive call inside retry!
              if (calleeFn.id === currentFn.id) {
                recordChain(site, accNodes, true, rootFn?.outerTimeoutMs ?? null);
              }
              continue;
            }

            const calleeSites = retrySitesByFnId.get(calleeFn.id) ?? [];
            const activeCalleeSites = calleeSites.filter(
              (s) => s.maxAttempts === null || s.maxAttempts > 1
            );

            visitedFns.add(calleeFn.id);
            if (activeCalleeSites.length > 0) {
              for (const cs of activeCalleeSites) {
                const nextNodes = [...accNodes, toNode(cs)];
                extended = true;
                if (cs.kind === 'sdk-client' || cs.kind === 'http-adapter') {
                  recordChain(site, nextNodes, false, rootFn?.outerTimeoutMs ?? null);
                } else {
                  dfs(calleeFn, cs, nextNodes, cs.line, cs.endLine);
                }
              }
            } else {
              // Transparent helper function that may invoke an SDK client or another retry function
              dfs(calleeFn, currentSite, accNodes, calleeFn.line, calleeFn.endLine);
            }
            visitedFns.delete(calleeFn.id);
          }
        }

        if (!extended && accNodes.length > 1) {
          recordChain(site, accNodes, false, rootFn?.outerTimeoutMs ?? null);
        }
      }

      const startLine = site.kind === 'decorator' ? rootFn.line : site.line;
      const endLine = site.kind === 'decorator' ? rootFn.endLine : site.endLine;
      dfs(rootFn, site, [rootNode], startLine, endLine);
    }
  }

  return {
    filesByRel,
    fnById,
    retrySiteById,
    chains: allChains,
    chainByRootSiteId,
  };
}
