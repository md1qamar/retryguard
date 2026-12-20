export type Severity = 'critical' | 'high' | 'medium' | 'low';

export type RuleId =
  | 'RG001'
  | 'RG002'
  | 'RG003'
  | 'RG004'
  | 'RG005'
  | 'RG006'
  | 'RG007'
  | 'RG008'
  | 'RG009'
  | 'RG010';

export type Language = 'typescript' | 'javascript' | 'python';

export type RetryKind =
  | 'sdk-client'
  | 'decorator'
  | 'wrapper'
  | 'manual-loop'
  | 'http-adapter';

export type BackoffKind =
  | 'exponential-jitter'
  | 'exponential-no-jitter'
  | 'fixed-no-jitter'
  | 'fixed-jitter'
  | 'none'
  | 'unknown';

export interface RuleDefinition {
  id: RuleId;
  defaultSeverity: Severity;
  title: string;
  description: string;
  remediation: string;
}

export interface SdkProfile {
  id: string;
  name: string;
  language: 'js' | 'python' | 'both';
  constructors: string[];
  packageNames: string[];
  defaultMaxRetries: number;
  defaultAttempts: number;
  retryOptionNames: string[];
  defaultTimeoutMs: number | null;
  timeoutOptionNames: string[];
  idempotencyHint: string;
  notes: string;
}

export interface CallReference {
  calleeName: string;
  receiverName?: string;
  line: number;
  column: number;
  isInsideRetry: boolean;
  isStreamingCall: boolean;
}

export interface ParsedFunction {
  id: string;
  file: string;
  name: string;
  qualifiedName: string;
  language: Language;
  line: number;
  endLine: number;
  isAsync: boolean;
  isGenerator: boolean;
  calls: CallReference[];
  outerTimeoutMs: number | null;
  hasOuterAbortTimeout: boolean;
}

export interface MutationSite {
  kind:
    | 'http-mutation'
    | 'db-write'
    | 'payment'
    | 'messaging'
    | 'fs-or-exec'
    | 'llm-call';
  label: string;
  line: number;
  hasIdempotencyKey: boolean;
}

export interface ConstructorRange {
  startOffset: number;
  endOffset: number;
  hasOptionsObject: boolean;
  rawArgsText: string;
}

export interface RetrySite {
  id: string;
  file: string;
  language: Language;
  functionName: string;
  functionId: string;
  kind: RetryKind;
  library: string;
  sdkProfileId?: string;
  line: number;
  endLine: number;
  column: number;
  maxAttempts: number | null;
  explicitRetryConfig: boolean;
  usesDefaultSdkRetries: boolean;
  backoff: BackoffKind;
  hasJitter: boolean;
  hasMaxBackoffCap: boolean;
  perAttemptTimeoutMs: number | null;
  hasExplicitTimeout: boolean;
  catchesBroadly: boolean;
  filtersNonRetryableErrors: boolean;
  respectsRetryAfter: boolean;
  hasIdempotencyKey: boolean;
  mutationsInside: MutationSite[];
  streamsInside: string[];
  variableName?: string;
  snippet: string;
  constructorRange?: ConstructorRange;
  retryDelayBaseMs?: number;
}

export interface StreamSpanSite {
  id: string;
  file: string;
  language: Language;
  functionName: string;
  line: number;
  endLine: number;
  spanLibrary: string;
  issueKind:
    | 'premature-outer-finally'
    | 'missing-in-generator-finally'
    | 'retry-around-stream'
    | 'safe';
  snippet: string;
}

export interface ImportMapping {
  localName: string;
  importedName: string;
  sourceSpecifier: string;
  resolvedFile?: string;
}

export interface ExtractedFile {
  file: string;
  language: Language;
  content: string;
  imports: ImportMapping[];
  functions: ParsedFunction[];
  retrySites: RetrySite[];
  streamSpans: StreamSpanSite[];
  clientBindings: Record<string, string>;
}

export interface AmplificationNode {
  label: string;
  file: string;
  line: number;
  kind: RetryKind;
  attempts: number | null;
  timeoutMs: number | null;
  library: string;
}

export interface AmplificationChain {
  id: string;
  rootFunction: string;
  rootFile: string;
  rootLine: number;
  nodes: AmplificationNode[];
  effectiveAttempts: number | null;
  isCompound: boolean;
  hasCycle: boolean;
  worstCaseWallClockMs: number | null;
  outerTimeoutMs: number | null;
  timeoutInversion: boolean;
  estimatedBlastMultiplier: number;
}

export interface PatchHunk {
  file: string;
  line: number;
  ruleId: RuleId;
  description: string;
  before: string;
  after: string;
  startOffset: number;
  endOffset: number;
  replacement: string;
}

export interface Finding {
  id: string;
  ruleId: RuleId;
  severity: Severity;
  title: string;
  message: string;
  file: string;
  line: number;
  column: number;
  functionName: string;
  amplificationFactor?: number | null;
  estimatedCostUsd?: number;
  chain?: AmplificationNode[];
  snippet: string;
  remediation: string;
  patch?: PatchHunk;
}

export interface AuditOptions {
  targetDir: string;
  maxRaf?: number;
  failOn?: Severity;
  costPerCallUsd?: number;
  exclude?: string[];
}

export interface SdkInventoryEntry {
  file: string;
  line: number;
  library: string;
  functionName: string;
  defaultAttempts: number;
  configuredAttempts: number | null;
  timeoutMs: number | null;
}

export interface AuditSummary {
  filesScanned: number;
  tsJsFiles: number;
  pythonFiles: number;
  retrySitesFound: number;
  sdkClientsFound: number;
  compoundChainsFound: number;
  maxEffectiveAttempts: number | null;
  totalFindings: number;
  bySeverity: Record<Severity, number>;
  byRule: Record<string, number>;
  resilienceScore: number;
  passed: boolean;
  failReason?: string;
}

export interface AuditReport {
  tool: 'retryguard';
  version: string;
  generatedAt: string;
  targetDir: string;
  summary: AuditSummary;
  sdkInventory: SdkInventoryEntry[];
  chains: AmplificationChain[];
  findings: Finding[];
  patches: PatchHunk[];
}

export interface SimulationScenarioConfig {
  outerAttempts: number;
  innerAttempts: number;
  concurrentWorkers: number;
  baseDelayMs: number;
  costPerCallUsd: number;
  perAttemptTimeoutMs: number;
  outerDeadlineMs: number;
}

export interface SimulationOutcome {
  scenarioId: string;
  name: string;
  vulnerable: {
    httpRequests: number;
    amplificationFactor: number;
    wastedCostUsd: number;
    workerCollisionRate: number;
    zombieRequests: number;
    leakedOrPrematureSpans: number;
    corruptedStreamChunks: number;
    duplicateMutations: number;
  };
  hardened: {
    httpRequests: number;
    amplificationFactor: number;
    wastedCostUsd: number;
    workerCollisionRate: number;
    zombieRequests: number;
    leakedOrPrematureSpans: number;
    corruptedStreamChunks: number;
    duplicateMutations: number;
  };
  reductionPercent: number;
  summary: string;
}

export interface SimulationReport {
  tool: 'retryguard';
  generatedAt: string;
  config: SimulationScenarioConfig;
  scenarios: SimulationOutcome[];
  totalVulnerableRequests: number;
  totalHardenedRequests: number;
  overallRequestReductionPercent: number;
  totalVulnerableCostUsd: number;
  totalHardenedCostUsd: number;
}

export interface ProbeReport {
  tool: 'retryguard';
  generatedAt: string;
  serverUrl: string;
  scenarios: Array<{
    id: string;
    label: string;
    vulnerableRequests: number;
    hardenedRequests: number;
    vulnerableStatusTrace: number[];
    hardenedStatusTrace: number[];
    duplicateIdempotencyCollisions: number;
    vulnerableStreamChunksBeforeThrow: number;
    hardenedStreamSpanState: 'closed-with-error' | 'leaked-or-premature';
    reductionPercent: number;
    detail: string;
  }>;
  passed: boolean;
}
