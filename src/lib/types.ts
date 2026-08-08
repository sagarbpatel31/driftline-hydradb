export type RetrievalStrategy = "fast" | "thinking" | "adaptive";

export type RetrievalMode = Exclude<RetrievalStrategy, "adaptive">;

export type DataMode = "fixture" | "hydradb" | "fixture-fallback";

export interface LiveFallbackError {
  code: string;
  retryable: boolean;
}

export type EvidenceSource =
  | "slack"
  | "github"
  | "linear"
  | "posthog"
  | "document";

export type EvidenceFreshness = "current" | "superseded" | "stale";

export type JsonPrimitive = string | number | boolean | null;

export type JsonValue =
  | JsonPrimitive
  | JsonValue[]
  | { [key: string]: JsonValue };

/**
 * A normalized, provider-independent piece of incident evidence.
 *
 * `occurredAt` is the time the underlying event happened, while `indexedAt`
 * makes ingestion lag explicit. `relatedIds` is the deterministic stand-in for
 * the graph HydraDB builds across people, services, tickets, and changes.
 */
export interface EvidenceRecord {
  id: string;
  source: EvidenceSource;
  kind: string;
  title: string;
  summary: string;
  content: string;
  author: string;
  occurredAt: string;
  indexedAt: string;
  url: string;
  entities: string[];
  tags: string[];
  relatedIds: string[];
  freshness: EvidenceFreshness;
  supersededBy?: string;
  confidence: number;
  metadata: Record<string, JsonValue>;
}

export interface GoldenHop {
  id: string;
  label: string;
  query: string;
  claim: string;
  evidenceIds: string[];
}

export type GoldenDifficulty = "lookup" | "multi-hop" | "adversarial";

/** A benchmark question with a fact-level answer key and provenance key. */
export interface GoldenQuestion {
  id: string;
  question: string;
  intent: string;
  expectedAnswer: string;
  expectedFacts: string[];
  requiredEvidenceIds: string[];
  optionalEvidenceIds: string[];
  requiredSources: EvidenceSource[];
  hops: GoldenHop[];
  difficulty: GoldenDifficulty;
  tags: string[];
}

export interface EvidenceMatch {
  record: EvidenceRecord;
  /** Normalized relevance in the inclusive range [0, 1]. */
  score: number;
  matchedTerms: string[];
  reason?: string;
}

export interface RetrievalTrace {
  id?: string;
  label?: string;
  query: string;
  mode: RetrievalMode;
  /** Deterministic simulated latency; no wall-clock timing is used. */
  latencyMs: number;
  confidence: number;
  resultIds: string[];
  escalationReason?: string;
}

export type ContradictionSeverity = "low" | "medium" | "high";

export interface EvidenceContradiction {
  id: string;
  title: string;
  summary: string;
  recordIds: string[];
  severity?: ContradictionSeverity;
  resolution?: string;
  preferredRecordIds?: string[];
}

export interface InvestigationMetrics {
  latencyMs: number;
  /** Sum of individual retrieval-call durations when calls overlap. */
  retrievalLatencyMs?: number;
  /** User-observed investigation duration, including parallel retrieval. */
  wallClockMs?: number;
  calls: number;
  fastCalls: number;
  thinkingCalls: number;
  /** Relative demo cost units, not a provider bill. */
  estimatedCost: number;
  evidenceRecall?: number;
  sourceCoverage?: number;
}

export interface InvestigationResult {
  question: string;
  strategy: RetrievalStrategy;
  answer: string;
  confidence: number;
  evidence: EvidenceMatch[];
  trace: RetrievalTrace[];
  contradictions: EvidenceContradiction[];
  metrics: InvestigationMetrics;
}

export interface BenchmarkCaseResult {
  strategy: RetrievalStrategy;
  answer: string;
  expectedAnswer: string;
  accuracy: number;
  correct: boolean;
  evidenceRecall: number;
  sourceCoverage: number;
  latencyMs: number;
  calls: number;
  fastCalls: number;
  thinkingCalls: number;
  estimatedCost: number;
  escalated: boolean;
  evidenceIds: string[];
}

export interface BenchmarkCase {
  questionId: string;
  question: string;
  difficulty: GoldenDifficulty;
  expectedAnswer: string;
  requiredEvidenceIds: string[];
  results: Record<RetrievalStrategy, BenchmarkCaseResult>;
}

export interface BenchmarkStrategySummary {
  strategy: RetrievalStrategy;
  accuracy: number;
  evidenceRecall: number;
  sourceCoverage: number;
  latencyMs: number;
  calls: number;
  fastCalls: number;
  thinkingCalls: number;
  estimatedCost: number;
  correct: number;
  total: number;
  escalationRate: number;
}

export interface BenchmarkReport {
  generatedAt: string;
  corpus: {
    records: number;
    questions: number;
    sources: EvidenceSource[];
  };
  strategies: BenchmarkStrategySummary[];
  cases: BenchmarkCase[];
  recommendedStrategy: RetrievalStrategy;
  notes: string[];
}
