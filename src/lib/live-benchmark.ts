import {
  BENCHMARK_STRATEGIES,
  runBenchmark,
  scoreFactAccuracy,
} from "./benchmark";
import {
  FIXTURE_BY_ID,
  FIXTURE_RECORDS,
  GOLDEN_QUESTIONS,
} from "./fixtures";
import { investigateWithHydra } from "./hydradb";
import { isLocalDevelopmentRequest, type LocalRequestLike } from "./local-access";
import type {
  BenchmarkReport,
  EvidenceSource,
  GoldenDifficulty,
  GoldenQuestion,
  InvestigationResult,
  RetrievalStrategy,
} from "./types";

export const LIVE_BENCHMARK_TOTAL_CASES =
  GOLDEN_QUESTIONS.length * BENCHMARK_STRATEGIES.length;

type RuntimeEnvironment = Record<string, string | undefined>;

export type SafeJsonValue =
  | string
  | number
  | boolean
  | null
  | SafeJsonValue[]
  | { [key: string]: SafeJsonValue };

export type BenchmarkReadinessSnapshot = {
  demoReady: boolean;
  blockingReasons: string[];
} & Record<string, SafeJsonValue>;

export interface SafeBenchmarkCaseResult {
  strategy: RetrievalStrategy;
  accuracy: number;
  correct: boolean;
  evidenceRecall: number;
  sourceCoverage: number;
  retrievalLatencyMs: number;
  wallClockMs: number;
  calls: number;
  fastCalls: number;
  thinkingCalls: number;
  normalizedCost: number;
  escalated: boolean;
  evidenceIds: string[];
  missingEvidenceIds: string[];
  sources: EvidenceSource[];
  missingSources: EvidenceSource[];
}

export interface SafeBenchmarkCase {
  questionId: string;
  question: string;
  difficulty: GoldenDifficulty;
  requiredEvidenceIds: string[];
  requiredSources: EvidenceSource[];
  results: Record<RetrievalStrategy, SafeBenchmarkCaseResult>;
}

export interface SafeBenchmarkStrategySummary {
  strategy: RetrievalStrategy;
  accuracy: number;
  evidenceRecall: number;
  sourceCoverage: number;
  retrievalLatencyMs: number;
  wallClockMs: number;
  calls: number;
  fastCalls: number;
  thinkingCalls: number;
  normalizedCost: number;
  correct: number;
  total: number;
  escalationRate: number;
}

export interface SafeBenchmarkReport {
  generatedAt: string;
  corpus: {
    expectedRecords: number;
    retrievedRecords: number;
    questions: number;
    sources: EvidenceSource[];
  };
  strategies: SafeBenchmarkStrategySummary[];
  cases: SafeBenchmarkCase[];
  recommendedStrategy: RetrievalStrategy;
  notes: string[];
}

export interface BenchmarkStrategyDelta {
  strategy: RetrievalStrategy;
  accuracy: number;
  evidenceRecall: number;
  sourceCoverage: number;
  calls: number;
  escalationRate: number;
  normalizedCost: number;
  wallClockMs: number;
}

export interface PairedBenchmarkReport {
  runId: string;
  generatedAt: string;
  readiness: BenchmarkReadinessSnapshot;
  fixtureReport: SafeBenchmarkReport;
  hydraReport: SafeBenchmarkReport;
  strategyDeltas: BenchmarkStrategyDelta[];
}

export interface LiveBenchmarkAcceptance {
  passed: boolean;
  reasons: string[];
}

export interface SafeBenchmarkFailure {
  code:
    | "BENCHMARK_DISABLED"
    | "LOCAL_ONLY"
    | "PRODUCTION_FORBIDDEN"
    | "HYDRA_NOT_READY"
    | "BENCHMARK_FAILED";
  message: string;
}

export type LiveBenchmarkEvent =
  | {
      type: "run_started";
      runId: string;
      timestamp: string;
      totalCases: number;
      totalQuestions: number;
      strategies: RetrievalStrategy[];
      readiness: BenchmarkReadinessSnapshot;
    }
  | {
      type: "case_completed";
      runId: string;
      timestamp: string;
      sequence: number;
      totalCases: number;
      questionId: string;
      strategy: RetrievalStrategy;
      result: SafeBenchmarkCaseResult;
    }
  | {
      type: "run_completed";
      runId: string;
      timestamp: string;
      report: PairedBenchmarkReport;
    }
  | {
      type: "run_failed";
      runId: string;
      timestamp: string;
      completedCases: number;
      failure: SafeBenchmarkFailure;
    };

export interface LiveBenchmarkDependencies {
  getReadiness: () => Promise<unknown>;
  investigate?: (
    question: string,
    strategy: RetrievalStrategy,
  ) => Promise<InvestigationResult>;
  fixtureReport?: () => BenchmarkReport;
  emit?: (event: LiveBenchmarkEvent) => void | Promise<void>;
  now?: () => Date;
  monotonicNow?: () => number;
  runId?: () => string;
}

export interface LiveBenchmarkAccessOptions {
  env?: RuntimeEnvironment;
  request?: LocalRequestLike;
  requestUrl?: string;
}

export class LiveBenchmarkError extends Error {
  readonly code: SafeBenchmarkFailure["code"];
  readonly status: number;

  constructor(
    code: SafeBenchmarkFailure["code"],
    message: string,
    status = 500,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "LiveBenchmarkError";
    this.code = code;
    this.status = status;
  }
}

const SENSITIVE_KEY =
  /(?:api[_-]?key|token|secret|credential|authorization|password|cookie|raw[_-]?error|evidence[_-]?(?:body|content))/i;

function runtimeEnvironment(): RuntimeEnvironment {
  const runtime = globalThis as typeof globalThis & {
    process?: { env?: RuntimeEnvironment };
  };
  return runtime.process?.env ?? {};
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function scrubString(value: string, env: RuntimeEnvironment): string {
  let safe = value
    .replace(/Bearer\s+[^\s,;]+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:xox[baprs]-|gh[pousr]_|sk-)[A-Za-z0-9_\-]+\b/g, "[REDACTED]");

  for (const [key, secret] of Object.entries(env)) {
    if (!SENSITIVE_KEY.test(key) || !secret || secret.length < 4) continue;
    safe = safe.split(secret).join("[REDACTED]");
  }
  return safe;
}

function sanitizeUnknown(
  value: unknown,
  env: RuntimeEnvironment,
  seen = new WeakSet<object>(),
): SafeJsonValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return scrubString(value, env);
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeUnknown(item, env, seen));
  }

  const output: Record<string, SafeJsonValue> = {};
  for (const [key, child] of Object.entries(value)) {
    if (SENSITIVE_KEY.test(key)) continue;
    output[key] = sanitizeUnknown(child, env, seen);
  }
  return output;
}

function stringList(value: unknown, env: RuntimeEnvironment): string[] {
  return Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === "string")
        .map((item) => scrubString(item, env))
    : [];
}

/** Defensively strips credentials and raw diagnostic payloads from readiness. */
export function sanitizeReadinessSnapshot(
  input: unknown,
  env: RuntimeEnvironment = runtimeEnvironment(),
): BenchmarkReadinessSnapshot {
  const source = isPlainObject(input) ? input : {};
  const sanitized = sanitizeUnknown(source, env);
  const safeObject = isPlainObject(sanitized) ? sanitized : {};
  const blockingReasons = stringList(
    source.blockingReasons ?? source.blockers,
    env,
  );
  return {
    ...safeObject,
    demoReady: source.demoReady === true,
    blockingReasons,
  } as BenchmarkReadinessSnapshot;
}

/** Throws before any HydraDB work when the benchmark is not explicitly local. */
export function assertLiveBenchmarkAccess(
  options: LiveBenchmarkAccessOptions = {},
): void {
  const env = options.env ?? runtimeEnvironment();
  if (env.NODE_ENV === "production") {
    throw new LiveBenchmarkError(
      "PRODUCTION_FORBIDDEN",
      "The live benchmark is disabled in production.",
      403,
    );
  }
  if (env.DRIFTLINE_ENABLE_LIVE_BENCHMARK !== "true") {
    throw new LiveBenchmarkError(
      "BENCHMARK_DISABLED",
      "Set DRIFTLINE_ENABLE_LIVE_BENCHMARK=true to run the local live benchmark.",
      403,
    );
  }
  const request = options.request ?? options.requestUrl;
  if (request && !isLocalDevelopmentRequest(request, env)) {
      throw new LiveBenchmarkError(
        "LOCAL_ONLY",
        "The live benchmark accepts localhost requests only.",
        403,
      );
  }
}

/** Maps arbitrary failures to a stable message safe to stream or print. */
export function safeBenchmarkFailure(error: unknown): SafeBenchmarkFailure {
  if (error instanceof LiveBenchmarkError) {
    return { code: error.code, message: error.message };
  }
  return {
    code: "BENCHMARK_FAILED",
    message: "The live benchmark failed. Check the local server logs and HydraDB readiness.",
  };
}

function sourceList(result: InvestigationResult): EvidenceSource[] {
  return [...new Set(result.evidence.map((item) => item.record.source))].sort();
}

function toSafeCaseResult(
  question: GoldenQuestion,
  strategy: RetrievalStrategy,
  result: InvestigationResult,
  wallClockMs: number,
): SafeBenchmarkCaseResult {
  const evidenceIds = [
    ...new Set(result.evidence.map((item) => scrubString(item.record.id, runtimeEnvironment()))),
  ];
  const idSet = new Set(evidenceIds);
  const sources = sourceList(result);
  const sourceSet = new Set(sources);
  const accuracy = round(scoreFactAccuracy(question, result));
  const retrievalLatencyMs =
    result.metrics.retrievalLatencyMs ??
    result.trace.reduce((sum, item) => sum + item.latencyMs, 0);

  return {
    strategy,
    accuracy,
    correct: accuracy === 1,
    evidenceRecall: round(result.metrics.evidenceRecall ?? 0),
    sourceCoverage: round(result.metrics.sourceCoverage ?? 0),
    retrievalLatencyMs: round(retrievalLatencyMs, 1),
    wallClockMs: round(Math.max(0, wallClockMs), 1),
    calls: result.metrics.calls,
    fastCalls: result.metrics.fastCalls,
    thinkingCalls: result.metrics.thinkingCalls,
    normalizedCost: round(result.metrics.estimatedCost, 4),
    escalated: strategy === "adaptive" && result.metrics.thinkingCalls > 0,
    evidenceIds,
    missingEvidenceIds: question.requiredEvidenceIds.filter((id) => !idSet.has(id)),
    sources,
    missingSources: question.requiredSources.filter((source) => !sourceSet.has(source)),
  };
}

function summarizeCases(cases: SafeBenchmarkCase[]): SafeBenchmarkStrategySummary[] {
  return BENCHMARK_STRATEGIES.map((strategy) => {
    const results = cases.map((item) => item.results[strategy]);
    const correct = results.filter((item) => item.correct).length;
    return {
      strategy,
      accuracy: round(mean(results.map((item) => item.accuracy))),
      evidenceRecall: round(mean(results.map((item) => item.evidenceRecall))),
      sourceCoverage: round(mean(results.map((item) => item.sourceCoverage))),
      retrievalLatencyMs: round(mean(results.map((item) => item.retrievalLatencyMs)), 1),
      wallClockMs: round(mean(results.map((item) => item.wallClockMs)), 1),
      calls: round(mean(results.map((item) => item.calls)), 2),
      fastCalls: round(mean(results.map((item) => item.fastCalls)), 2),
      thinkingCalls: round(mean(results.map((item) => item.thinkingCalls)), 2),
      normalizedCost: round(mean(results.map((item) => item.normalizedCost)), 4),
      correct,
      total: results.length,
      escalationRate:
        strategy === "adaptive"
          ? round(mean(results.map((item) => (item.escalated ? 1 : 0))))
          : 0,
    };
  });
}

function fixtureResultSources(evidenceIds: string[]): EvidenceSource[] {
  return [
    ...new Set(
      evidenceIds
        .map((id) => FIXTURE_BY_ID.get(id)?.source)
        .filter((source): source is EvidenceSource => Boolean(source)),
    ),
  ].sort();
}

function safeFixtureReport(report: BenchmarkReport): SafeBenchmarkReport {
  const questionById = new Map(GOLDEN_QUESTIONS.map((question) => [question.id, question]));
  const cases: SafeBenchmarkCase[] = report.cases.map((benchmarkCase) => {
    const question = questionById.get(benchmarkCase.questionId);
    if (!question) {
      throw new LiveBenchmarkError(
        "BENCHMARK_FAILED",
        "The fixture benchmark contains an unknown golden question.",
      );
    }
    const entries = BENCHMARK_STRATEGIES.map((strategy) => {
      const result = benchmarkCase.results[strategy];
      const sources = fixtureResultSources(result.evidenceIds);
      const sourceSet = new Set(sources);
      return [
        strategy,
        {
          strategy,
          accuracy: result.accuracy,
          correct: result.correct,
          evidenceRecall: result.evidenceRecall,
          sourceCoverage: result.sourceCoverage,
          retrievalLatencyMs: result.latencyMs,
          wallClockMs: result.latencyMs,
          calls: result.calls,
          fastCalls: result.fastCalls,
          thinkingCalls: result.thinkingCalls,
          normalizedCost: result.estimatedCost,
          escalated: result.escalated,
          evidenceIds: [...result.evidenceIds],
          missingEvidenceIds: question.requiredEvidenceIds.filter(
            (id) => !result.evidenceIds.includes(id),
          ),
          sources,
          missingSources: question.requiredSources.filter(
            (source) => !sourceSet.has(source),
          ),
        } satisfies SafeBenchmarkCaseResult,
      ] as const;
    });
    return {
      questionId: question.id,
      question: question.question,
      difficulty: question.difficulty,
      requiredEvidenceIds: [...question.requiredEvidenceIds],
      requiredSources: [...question.requiredSources],
      results: Object.fromEntries(entries) as Record<
        RetrievalStrategy,
        SafeBenchmarkCaseResult
      >,
    };
  });

  return {
    generatedAt: report.generatedAt,
    corpus: {
      expectedRecords: FIXTURE_RECORDS.length,
      retrievedRecords: FIXTURE_RECORDS.length,
      questions: GOLDEN_QUESTIONS.length,
      sources: [...report.corpus.sources],
    },
    strategies: summarizeCases(cases),
    cases,
    recommendedStrategy: report.recommendedStrategy,
    notes: [
      ...report.notes,
      "Fixture wall-clock values are deterministic comparison units, not measured time.",
    ],
  };
}

function strategyDeltas(
  fixture: SafeBenchmarkReport,
  hydra: SafeBenchmarkReport,
): BenchmarkStrategyDelta[] {
  return BENCHMARK_STRATEGIES.map((strategy) => {
    const baseline = fixture.strategies.find((item) => item.strategy === strategy);
    const live = hydra.strategies.find((item) => item.strategy === strategy);
    if (!baseline || !live) {
      throw new LiveBenchmarkError(
        "BENCHMARK_FAILED",
        "A benchmark strategy summary is missing.",
      );
    }
    return {
      strategy,
      accuracy: round(live.accuracy - baseline.accuracy),
      evidenceRecall: round(live.evidenceRecall - baseline.evidenceRecall),
      sourceCoverage: round(live.sourceCoverage - baseline.sourceCoverage),
      calls: round(live.calls - baseline.calls, 2),
      escalationRate: round(live.escalationRate - baseline.escalationRate),
      normalizedCost: round(live.normalizedCost - baseline.normalizedCost, 4),
      wallClockMs: round(live.wallClockMs - baseline.wallClockMs, 1),
    };
  });
}

function defaultRunId(): string {
  return globalThis.crypto?.randomUUID?.() ??
    `driftline-${Date.now().toString(36)}`;
}

/** Runs 18 live cases in a strict sequence and emits safe progress events. */
export async function runPairedBenchmark(
  dependencies: LiveBenchmarkDependencies,
): Promise<PairedBenchmarkReport> {
  const investigate = dependencies.investigate ?? investigateWithHydra;
  const fixture = dependencies.fixtureReport ?? runBenchmark;
  const emit = dependencies.emit ?? (() => undefined);
  const now = dependencies.now ?? (() => new Date());
  const monotonicNow =
    dependencies.monotonicNow ?? (() => globalThis.performance.now());
  const runId = (dependencies.runId ?? defaultRunId)();
  let completedCases = 0;

  try {
    const readiness = sanitizeReadinessSnapshot(await dependencies.getReadiness());
    await emit({
      type: "run_started",
      runId,
      timestamp: now().toISOString(),
      totalCases: LIVE_BENCHMARK_TOTAL_CASES,
      totalQuestions: GOLDEN_QUESTIONS.length,
      strategies: [...BENCHMARK_STRATEGIES],
      readiness,
    });

    if (!readiness.demoReady) {
      throw new LiveBenchmarkError(
        "HYDRA_NOT_READY",
        readiness.blockingReasons.length > 0
          ? `HydraDB is not demo-ready: ${readiness.blockingReasons.join(" ")}`
          : "HydraDB is not demo-ready. Run the readiness check for details.",
        409,
      );
    }

    const liveCases: SafeBenchmarkCase[] = [];
    for (const question of GOLDEN_QUESTIONS) {
      const partialResults: Partial<
        Record<RetrievalStrategy, SafeBenchmarkCaseResult>
      > = {};
      for (const strategy of BENCHMARK_STRATEGIES) {
        const startedAt = monotonicNow();
        const result = await investigate(question.question, strategy);
        const wallClockMs = Math.max(0, monotonicNow() - startedAt);
        const safeResult = toSafeCaseResult(
          question,
          strategy,
          result,
          wallClockMs,
        );
        partialResults[strategy] = safeResult;
        completedCases += 1;
        await emit({
          type: "case_completed",
          runId,
          timestamp: now().toISOString(),
          sequence: completedCases,
          totalCases: LIVE_BENCHMARK_TOTAL_CASES,
          questionId: question.id,
          strategy,
          result: safeResult,
        });
      }
      liveCases.push({
        questionId: question.id,
        question: question.question,
        difficulty: question.difficulty,
        requiredEvidenceIds: [...question.requiredEvidenceIds],
        requiredSources: [...question.requiredSources],
        results: partialResults as Record<
          RetrievalStrategy,
          SafeBenchmarkCaseResult
        >,
      });
    }

    const evidenceIds = new Set(
      liveCases.flatMap((item) =>
        BENCHMARK_STRATEGIES.flatMap(
          (strategy) => item.results[strategy].evidenceIds,
        ),
      ),
    );
    const observedSources = [
      ...new Set(
        liveCases.flatMap((item) =>
          BENCHMARK_STRATEGIES.flatMap(
            (strategy) => item.results[strategy].sources,
          ),
        ),
      ),
    ].sort();
    const generatedAt = now().toISOString();
    const hydraReport: SafeBenchmarkReport = {
      generatedAt,
      corpus: {
        expectedRecords: FIXTURE_RECORDS.length,
        retrievedRecords: evidenceIds.size,
        questions: GOLDEN_QUESTIONS.length,
        sources: observedSources,
      },
      strategies: summarizeCases(liveCases),
      cases: liveCases,
      recommendedStrategy: "adaptive",
      notes: [
        "HydraDB wall-clock values are measured end-to-end for each investigation.",
        "Retrieval latency is the sum of HydraDB query-call durations, including calls that overlap.",
        "Normalized cost is a relative comparison derived from fast and thinking call counts, not provider billing.",
        "Answers and evidence bodies are intentionally omitted from this report.",
      ],
    };
    const fixtureReport = safeFixtureReport(fixture());
    const report: PairedBenchmarkReport = {
      runId,
      generatedAt,
      readiness,
      fixtureReport,
      hydraReport,
      strategyDeltas: strategyDeltas(fixtureReport, hydraReport),
    };

    await emit({
      type: "run_completed",
      runId,
      timestamp: now().toISOString(),
      report,
    });
    return report;
  } catch (error) {
    const failure = safeBenchmarkFailure(error);
    await emit({
      type: "run_failed",
      runId,
      timestamp: now().toISOString(),
      completedCases,
      failure,
    });
    if (error instanceof LiveBenchmarkError) throw error;
    throw new LiveBenchmarkError(
      failure.code,
      failure.message,
      500,
      { cause: error },
    );
  }
}

/** Serializes only the intentionally safe paired-report shape. */
export function serializePairedBenchmarkReport(
  report: PairedBenchmarkReport,
): string {
  return `${JSON.stringify(sanitizeUnknown(report, runtimeEnvironment()), null, 2)}\n`;
}

/** Recording gate for the measurable Phase 2 acceptance criteria. */
export function evaluateLiveBenchmarkAcceptance(
  report: PairedBenchmarkReport,
): LiveBenchmarkAcceptance {
  const reasons: string[] = [];
  const adaptive = report.hydraReport.strategies.find(
    (item) => item.strategy === "adaptive",
  );
  const thinking = report.hydraReport.strategies.find(
    (item) => item.strategy === "thinking",
  );
  const rootCause = report.hydraReport.cases.find(
    (item) => item.questionId === "q-root-cause",
  )?.results.adaptive;

  if (!report.readiness.demoReady) reasons.push("HydraDB readiness did not pass.");
  if (!rootCause || rootCause.accuracy !== 1 || rootCause.sourceCoverage !== 1) {
    reasons.push("The default root-cause question lacks 100% fact support and source coverage.");
  }
  if (!adaptive || adaptive.correct !== 6 || adaptive.total !== 6) {
    reasons.push("Adaptive did not produce 6/6 provenance-backed live answers.");
  }
  if (!adaptive || adaptive.evidenceRecall < 0.9) {
    reasons.push("Adaptive live evidence recall is below 90%.");
  }
  if (!adaptive || !thinking || adaptive.thinkingCalls >= thinking.thinkingCalls) {
    reasons.push("Adaptive did not use fewer thinking calls than thinking-only.");
  }
  if (!adaptive || !thinking || adaptive.normalizedCost >= thinking.normalizedCost) {
    reasons.push("Adaptive normalized cost is not lower than thinking-only.");
  }
  return { passed: reasons.length === 0, reasons };
}

function percentage(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function markdownCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
}

/** Creates a submission-ready report with metrics and provenance IDs only. */
export function renderPairedBenchmarkMarkdown(
  report: PairedBenchmarkReport,
): string {
  const acceptance = evaluateLiveBenchmarkAcceptance(report);
  const lines = [
    "# Driftline paired HydraDB benchmark",
    "",
    `Run: \`${markdownCell(report.runId)}\`  `,
    `Generated: ${markdownCell(report.generatedAt)}  `,
    `Readiness: ${report.readiness.demoReady ? "demo-ready" : "blocked"}`,
    `Acceptance: ${acceptance.passed ? "passed" : "failed"}`,
    "",
    "## Strategy comparison",
    "",
    "| Strategy | Fixture accuracy | Live accuracy | Live recall | Live source coverage | Live wall time | Live calls | Live cost |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (const strategy of BENCHMARK_STRATEGIES) {
    const fixture = report.fixtureReport.strategies.find(
      (item) => item.strategy === strategy,
    );
    const live = report.hydraReport.strategies.find(
      (item) => item.strategy === strategy,
    );
    if (!fixture || !live) continue;
    lines.push(
      `| ${strategy} | ${percentage(fixture.accuracy)} | ${percentage(live.accuracy)} | ${percentage(live.evidenceRecall)} | ${percentage(live.sourceCoverage)} | ${live.wallClockMs} ms | ${live.calls} | ${live.normalizedCost} |`,
    );
  }

  lines.push("", "## Provenance misses", "");
  for (const benchmarkCase of report.hydraReport.cases) {
    for (const strategy of BENCHMARK_STRATEGIES) {
      const result = benchmarkCase.results[strategy];
      if (
        result.missingEvidenceIds.length === 0 &&
        result.missingSources.length === 0
      ) {
        continue;
      }
      lines.push(
        `- **${markdownCell(benchmarkCase.questionId)} / ${strategy}:** evidence ${markdownCell(result.missingEvidenceIds.join(", ") || "none")}; sources ${markdownCell(result.missingSources.join(", ") || "none")}.`,
      );
    }
  }
  if (lines.at(-1) === "") {
    lines.push("- No provenance misses.");
  }

  lines.push("", "## Recording acceptance", "");
  if (acceptance.passed) {
    lines.push("- All measurable live recording gates passed.");
  } else {
    lines.push(...acceptance.reasons.map((reason) => `- ${markdownCell(reason)}`));
  }

  lines.push(
    "",
    "Measured live wall time includes the complete investigation. Fixture timing and normalized cost are comparison units; neither represents vendor billing.",
    "",
  );
  return lines.join("\n");
}
