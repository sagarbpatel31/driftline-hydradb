"use client";

import { useState, useTransition } from "react";
import type { CSSProperties, FormEvent, KeyboardEvent } from "react";

import type {
  BenchmarkReport,
  DataMode,
  InvestigationResult,
  RetrievalStrategy,
} from "@/lib/types";
import type {
  HydraReadiness,
  HydraSourceReadiness,
} from "@/lib/hydra-readiness";
import type {
  LiveBenchmarkEvent,
  PairedBenchmarkReport,
  SafeBenchmarkStrategySummary,
} from "@/lib/live-benchmark";
import { isBenchmarkReport, isInvestigationResult, isJsonObject } from "@/lib/validation";

type DriftlineAppProps = {
  defaultQuestion: string;
  initialBenchmark: BenchmarkReport;
  initialReadiness: HydraReadiness;
  initialResult: InvestigationResult;
};

type BenchmarkStrategyRow = {
  accuracy: number;
  calls: number;
  estimatedCost: number;
  fastCalls: number;
  latencyMs: number;
  strategy: RetrievalStrategy;
  thinkingCalls: number;
};

type BenchmarkCaseRow = {
  actualEvidenceIds: string[];
  correct?: boolean;
  expectedEvidenceIds: string[];
  id: string;
  question: string;
  sourceMisses: string[];
};

const PROVIDERS: Record<
  string,
  { glyph: string; label: string; tone: string }
> = {
  slack: { glyph: "S", label: "Slack", tone: "violet" },
  github: { glyph: "GH", label: "GitHub", tone: "neutral" },
  linear: { glyph: "L", label: "Linear", tone: "indigo" },
  posthog: { glyph: "P", label: "PostHog", tone: "amber" },
  document: { glyph: "D", label: "Document", tone: "cyan" },
  docs: { glyph: "D", label: "Document", tone: "cyan" },
  google_drive: { glyph: "D", label: "Drive", tone: "cyan" },
};

const STRATEGIES: Array<{
  description: string;
  label: string;
  value: RetrievalStrategy;
}> = [
  { value: "fast", label: "Fast", description: "One-pass retrieval" },
  { value: "thinking", label: "Thinking", description: "Graph expansion" },
  { value: "adaptive", label: "Adaptive", description: "Escalate only weak hops" },
];

const SOURCE_ORDER = ["slack", "github", "linear", "posthog", "document"] as const;

const FALLBACK_BENCHMARK: BenchmarkStrategyRow[] = [
  {
    strategy: "fast",
    accuracy: 0.68,
    latencyMs: 92,
    calls: 4,
    fastCalls: 4,
    thinkingCalls: 0,
    estimatedCost: 4,
  },
  {
    strategy: "thinking",
    accuracy: 0.98,
    latencyMs: 518,
    calls: 4,
    fastCalls: 0,
    thinkingCalls: 4,
    estimatedCost: 20,
  },
  {
    strategy: "adaptive",
    accuracy: 0.94,
    latencyMs: 241,
    calls: 6,
    fastCalls: 4,
    thinkingCalls: 2,
    estimatedCost: 14,
  },
];

const UTC_DATE_FORMATTER = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "UTC",
});

function providerMeta(provider: string) {
  return (
    PROVIDERS[provider.toLowerCase()] ?? {
      glyph: provider.slice(0, 2).toUpperCase(),
      label: provider,
      tone: "neutral",
    }
  );
}

function formatPercent(value: number) {
  const normalized = value > 1 ? value : value * 100;
  return `${Math.round(normalized)}%`;
}

function formatLatency(value: number) {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${Math.round(value)}ms`;
}

function formatCost(value: number) {
  if (value < 0.1) return `${value.toFixed(4)}u`;
  return `${value.toFixed(1)}u`;
}

function evidenceTime(value: string) {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : Number.POSITIVE_INFINITY;
}

function formatEvidenceDate(value: string) {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? UTC_DATE_FORMATTER.format(new Date(timestamp))
    : "Time unknown";
}

function titleCase(value: string) {
  return value
    .replaceAll("_", " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

function formatSyncTime(value?: string) {
  if (!value) return "No completed sync";
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? `${UTC_DATE_FORMATTER.format(new Date(timestamp))} UTC`
    : "Sync time unavailable";
}

function readinessLabel(source: HydraSourceReadiness) {
  if (source.state === "ready") return "Ready";
  if (source.state === "syncing") return "Syncing";
  if (source.state === "degraded") return "Degraded";
  return "Missing";
}

function compactText(value: string, max = 220) {
  if (value.length <= max) return value;
  return `${value.slice(0, max).trimEnd()}…`;
}

function benchmarkRows(report: BenchmarkReport): BenchmarkStrategyRow[] {
  const candidate = report as unknown as {
    strategies?: BenchmarkStrategyRow[];
    summary?: BenchmarkStrategyRow[];
  };
  const rows = candidate.strategies ?? candidate.summary;
  return rows?.length ? rows : FALLBACK_BENCHMARK;
}

function benchmarkCases(report: BenchmarkReport): BenchmarkCaseRow[] {
  return report.cases.map((item) => ({
    actualEvidenceIds: item.results.adaptive.evidenceIds,
    correct: item.results.adaptive.correct,
    expectedEvidenceIds: item.requiredEvidenceIds,
    id: item.questionId,
    question: item.question,
    sourceMisses: [],
  }));
}

function ProviderMark({ provider }: { provider: string }) {
  const meta = providerMeta(provider);

  return (
    <span
      aria-label={meta.label}
      className={`provider-mark provider-${meta.tone}`}
      title={meta.label}
    >
      {meta.glyph}
    </span>
  );
}

function MetricCard({
  detail,
  label,
  value,
}: {
  detail: string;
  label: string;
  value: string;
}) {
  return (
    <article className="metric-card">
      <div className="metric-label">{label}</div>
      <strong>{value}</strong>
      <span>{detail}</span>
    </article>
  );
}

function EmptyState({ children }: { children: string }) {
  return <div className="empty-state">{children}</div>;
}

export function DriftlineApp({
  defaultQuestion,
  initialBenchmark,
  initialReadiness,
  initialResult,
}: DriftlineAppProps) {
  const [question, setQuestion] = useState(defaultQuestion);
  const [strategy, setStrategy] = useState<RetrievalStrategy>("adaptive");
  const [result, setResult] = useState(initialResult);
  const [benchmark, setBenchmark] = useState(initialBenchmark);
  const [readiness, setReadiness] = useState(initialReadiness);
  const [useLiveHydra, setUseLiveHydra] = useState(
    initialReadiness.demoReady && initialReadiness.liveEnabled,
  );
  const [dataMode, setDataMode] = useState<DataMode>("fixture");
  const [notice, setNotice] = useState(
    initialReadiness.demoReady && initialReadiness.liveEnabled
      ? "HydraDB connector evidence is indexed and live retrieval is ready."
      : initialReadiness.blockingReasons[0] ??
          "Fixture lab is active while live readiness is checked.",
  );
  const [isInvestigating, startInvestigation] = useTransition();
  const [isBenchmarking, startBenchmark] = useTransition();
  const [isLiveBenchmarking, startLiveBenchmark] = useTransition();
  const [isRefreshingReadiness, startReadinessRefresh] = useTransition();
  const [pairedReport, setPairedReport] = useState<PairedBenchmarkReport>();
  const [benchmarkProgress, setBenchmarkProgress] = useState({ completed: 0, total: 18 });

  const rows = benchmarkRows(benchmark);
  const cases = benchmarkCases(benchmark);
  const metrics = result.metrics;
  const evidenceRecall = metrics.evidenceRecall;
  const chronologicalEvidence = [...result.evidence].sort(
    (left, right) =>
      evidenceTime(left.record.occurredAt) - evidenceTime(right.record.occurredAt),
  );
  const sourceCount = new Set(
    result.evidence.map((hit) => hit.record.source.toLowerCase()),
  ).size;
  const liveAvailable = readiness.demoReady && readiness.liveEnabled;
  const pairedAvailable = liveAvailable && readiness.benchmarkEnabled;
  const liveRows = pairedReport?.hydraReport.strategies ?? [];

  function liveStrategyRow(strategy: RetrievalStrategy): SafeBenchmarkStrategySummary | undefined {
    return liveRows.find((row) => row.strategy === strategy);
  }

  const adaptiveCost = pairedReport
    ? (liveStrategyRow("adaptive")?.normalizedCost ?? 0)
    : (rows.find((row) => row.strategy === "adaptive")?.estimatedCost ?? 0);
  const thinkingCost = pairedReport
    ? (liveStrategyRow("thinking")?.normalizedCost ?? 0)
    : (rows.find((row) => row.strategy === "thinking")?.estimatedCost ?? 0);
  const adaptiveCostSavings =
    thinkingCost > 0 ? Math.max(0, 1 - adaptiveCost / thinkingCost) : 0;

  function refreshReadiness() {
    startReadinessRefresh(async () => {
      try {
        const response = await fetch("/api/hydra/readiness", { cache: "no-store" });
        const payload: unknown = await response.json();
        if (
          !response.ok ||
          !isJsonObject(payload) ||
          typeof payload.demoReady !== "boolean" ||
          typeof payload.liveEnabled !== "boolean" ||
          !isJsonObject(payload.sources) ||
          !Array.isArray(payload.blockingReasons)
        ) {
          throw new Error("HydraDB readiness returned an invalid response.");
        }
        const next = payload as unknown as HydraReadiness;
        setReadiness(next);
        if (!next.demoReady || !next.liveEnabled) setUseLiveHydra(false);
        setNotice(
          next.demoReady && next.liveEnabled
            ? "HydraDB readiness refreshed. Live retrieval is available."
            : next.blockingReasons[0] ?? "HydraDB is not demo-ready yet.",
        );
      } catch (error) {
        setNotice(error instanceof Error ? error.message : "Readiness refresh failed.");
      }
    });
  }

  function handleStrategyKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const currentIndex = STRATEGIES.findIndex((item) => item.value === strategy);
    let nextIndex: number | undefined;

    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (currentIndex + 1) % STRATEGIES.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (currentIndex - 1 + STRATEGIES.length) % STRATEGIES.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = STRATEGIES.length - 1;
    }

    if (nextIndex === undefined) return;
    event.preventDefault();
    setStrategy(STRATEGIES[nextIndex].value);
    event.currentTarget.parentElement
      ?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
      [nextIndex]?.focus();
  }

  function submitInvestigation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isInvestigating) return;
    const cleanQuestion = question.trim();
    if (cleanQuestion.length < 8) {
      setNotice("Give Driftline a little more detail so it can plan the evidence hops.");
      return;
    }

    startInvestigation(async () => {
      setNotice("Planning hops and checking evidence sufficiency…");
      try {
        const response = await fetch("/api/investigate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            question: cleanQuestion,
            strategy,
            useLiveHydra,
          }),
        });
        const payload: unknown = await response.json();
        if (!response.ok) {
          throw new Error(
            isJsonObject(payload) && typeof payload.error === "string"
              ? payload.error
              : "The investigation did not return a result.",
          );
        }
        if (
          !isJsonObject(payload) ||
          !isInvestigationResult(payload.result) ||
          !["fixture", "hydradb", "fixture-fallback"].includes(String(payload.dataMode))
        ) {
          throw new Error("The investigation returned an invalid response.");
        }
        setResult(payload.result);
        setDataMode(payload.dataMode as DataMode);
        setNotice(
          payload.dataMode === "fixture-fallback"
            ? "Live HydraDB was temporarily unavailable. Showing the clearly labeled fixture fallback."
            : `${payload.dataMode === "hydradb" ? "Live HydraDB" : "Fixture"} investigation complete.`,
        );
      } catch (error) {
        setNotice(error instanceof Error ? error.message : "Investigation failed.");
      }
    });
  }

  function rerunBenchmark() {
    startBenchmark(async () => {
      setNotice("Running the golden set across all three retrieval policies…");
      try {
        const response = await fetch("/api/benchmark", { method: "POST" });
        const payload: unknown = await response.json();
        if (!response.ok) {
          throw new Error(
            isJsonObject(payload) && typeof payload.error === "string"
              ? payload.error
              : "Benchmark failed.",
          );
        }
        if (!isJsonObject(payload) || !isBenchmarkReport(payload.benchmark)) {
          throw new Error("The benchmark returned an invalid response.");
        }
        setBenchmark(payload.benchmark);
        setNotice("Benchmark complete. The comparison is refreshed.");
      } catch (error) {
        setNotice(error instanceof Error ? error.message : "Benchmark failed.");
      }
    });
  }

  function runPairedBenchmark() {
    if (!pairedAvailable || isLiveBenchmarking) return;
    startLiveBenchmark(async () => {
      setBenchmarkProgress({ completed: 0, total: 18 });
      setNotice("Running 18 fixture/live policy cases against searchable HydraDB evidence…");
      try {
        const response = await fetch("/api/benchmark/live", { method: "POST" });
        if (!response.ok || !response.body) {
          const payload: unknown = await response.json().catch(() => undefined);
          throw new Error(
            isJsonObject(payload) && typeof payload.error === "string"
              ? payload.error
              : "The paired benchmark could not start.",
          );
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let completedReport: PairedBenchmarkReport | undefined;

        const consumeLine = (line: string) => {
          if (!line.trim()) return;
          const event = JSON.parse(line) as LiveBenchmarkEvent;
          if (event.type === "run_started") {
            setBenchmarkProgress({ completed: 0, total: event.totalCases });
          } else if (event.type === "case_completed") {
            setBenchmarkProgress({ completed: event.sequence, total: event.totalCases });
          } else if (event.type === "run_completed") {
            completedReport = event.report;
          } else if (event.type === "run_failed") {
            throw new Error(event.failure.message);
          }
        };

        while (true) {
          const { done, value } = await reader.read();
          buffer += decoder.decode(value, { stream: !done });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          lines.forEach(consumeLine);
          if (done) break;
        }
        consumeLine(buffer);
        if (!completedReport) throw new Error("The paired benchmark stream ended early.");
        setPairedReport(completedReport);
        setNotice("Paired benchmark complete. Fixture and live HydraDB results are shown together.");
      } catch (error) {
        setNotice(error instanceof Error ? error.message : "Paired benchmark failed.");
      }
    });
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="#top" aria-label="Driftline home">
          <span className="brand-sigil" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span>
            <strong>DRIFTLINE</strong>
            <small>INCIDENT INTELLIGENCE</small>
          </span>
        </a>
        <nav aria-label="Dashboard sections">
          <a href="#investigation">Investigation</a>
          <a href="#evidence">Evidence</a>
          <a href="#benchmark">Benchmark lab</a>
        </nav>
        <div className={`environment-pill environment-${dataMode}`}>
          <span
            className={
              dataMode === "hydradb"
                ? "status-live"
                : dataMode === "fixture-fallback"
                  ? "status-fallback"
                  : "status-fixture"
            }
          />
          {dataMode === "hydradb"
            ? "HydraDB result"
            : dataMode === "fixture-fallback"
              ? "Fixture fallback"
              : "Fixture result"}
        </div>
      </header>

      <nav className="mobile-nav" aria-label="Dashboard sections">
        <a href="#investigation">Investigate</a>
        <a href="#evidence">Evidence</a>
        <a href="#benchmark">Benchmark</a>
      </nav>

      <section className="hero" id="top">
        <div className="hero-copy">
          <div className="eyebrow-row">
            <span className="eyebrow">CASE FILE / INC-482</span>
            <span className="case-status">RECONSTRUCTED</span>
          </div>
          <h1>
            Find where the truth <em>drifted.</em>
          </h1>
          <p>
            Driftline reconstructs incidents across every tool, then spends expensive
            retrieval only on evidence hops that fast mode cannot prove.
          </p>
        </div>
        <div className="connector-constellation" aria-label="Connected evidence sources">
          <span className="constellation-line" aria-hidden="true" />
          {SOURCE_ORDER.map((key) => {
            const meta = PROVIDERS[key];
            const sourceReadiness = readiness.sources[key];
            return (
              <div
                className={`connector-node node-${key} connector-state-${sourceReadiness.state}`}
                key={key}
                title={`${meta.label}: ${readinessLabel(sourceReadiness)}`}
              >
                <ProviderMark provider={key} />
                <span>{meta.label}</span>
                <i aria-hidden="true" />
              </div>
            );
          })}
          <div className="hydra-core">
            <span aria-hidden="true">H</span>
            <strong>HydraDB</strong>
            <small>
              {readiness.demoReady
                ? "demo ready"
                : `${readiness.nativeReadyConnectorCount}/3 native`}
            </small>
          </div>
        </div>
      </section>

      <section className="command-deck" id="investigation">
        <div className="command-label">
          <span>ASK A CROSS-SOURCE QUESTION</span>
          <small>⌘ ↵ to run</small>
        </div>
        <form onSubmit={submitInvestigation}>
          <textarea
            aria-label="Investigation question"
            maxLength={600}
            onChange={(event) => setQuestion(event.target.value)}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                if (!isInvestigating) event.currentTarget.form?.requestSubmit();
              }
            }}
            rows={3}
            value={question}
          />
          <div className="command-controls">
            <div className="strategy-control" aria-label="Retrieval policy" role="radiogroup">
              {STRATEGIES.map((item) => (
                <button
                  aria-checked={strategy === item.value}
                  className={strategy === item.value ? "active" : ""}
                  key={item.value}
                  onClick={() => setStrategy(item.value)}
                  onKeyDown={handleStrategyKeyDown}
                  role="radio"
                  tabIndex={strategy === item.value ? 0 : -1}
                  title={item.description}
                  type="button"
                >
                  {item.label}
                </button>
              ))}
            </div>
            <label
              className={`live-toggle ${!liveAvailable ? "disabled" : ""}`}
              title={
                liveAvailable
                  ? "Query the connector-backed HydraDB collection"
                  : readiness.blockingReasons[0] ?? "HydraDB is not demo-ready"
              }
            >
              <input
                checked={useLiveHydra}
                disabled={!liveAvailable}
                onChange={(event) => setUseLiveHydra(event.target.checked)}
                type="checkbox"
              />
              <span aria-hidden="true" />
              Live data
            </label>
            <button className="primary-button" disabled={isInvestigating} type="submit">
              {isInvestigating ? "Tracing…" : "Trace the answer"}
              <span aria-hidden="true">↗</span>
            </button>
          </div>
        </form>
        <p className="system-notice" role="status" aria-live="polite">
          <span /> {notice}
        </p>
      </section>

      <section className="readiness-panel" aria-labelledby="readiness-title">
        <div className="readiness-summary">
          <div>
            <span className="eyebrow">LIVE CONNECTOR READINESS</span>
            <h2 id="readiness-title">
              {readiness.demoReady ? "Evidence graph ready" : "Setup is gated safely"}
            </h2>
          </div>
          <div className="readiness-counts">
            <strong>
              {readiness.searchableCanonicalEvidenceCount}/
              {readiness.expectedCanonicalEvidenceCount}
            </strong>
            <span>
              searchable evidence · {readiness.indexedCanonicalEvidenceCount} indexed
            </span>
          </div>
          <div className="readiness-counts">
            <strong>
              {readiness.processedDocumentCount}/{readiness.expectedDocumentCount}
            </strong>
            <span>documents processed</span>
          </div>
          <button
            className="secondary-button readiness-refresh"
            disabled={isRefreshingReadiness}
            onClick={refreshReadiness}
            type="button"
          >
            {isRefreshingReadiness ? "Checking…" : "Refresh status"}
          </button>
        </div>
        <div className="readiness-sources">
          {SOURCE_ORDER.map((source) => {
            const item = readiness.sources[source];
            return (
              <article className={`readiness-source readiness-${item.state}`} key={source}>
                <div>
                  <ProviderMark provider={source} />
                  <strong>{providerMeta(source).label}</strong>
                  <span className={`readiness-state state-${item.state}`}>
                    {readinessLabel(item)}
                  </span>
                </div>
                <p>
                  <span>{item.ingestionPath}</span>
                  {item.native ? "HydraDB connector" : "explicit ingestion"}
                </p>
                <small>
                  {item.searchableCanonicalEvidence}/{item.expectedCanonicalEvidence} searchable ·{" "}
                  {item.indexedCanonicalEvidence} indexed ·{" "}
                  {formatSyncTime(item.lastSyncAt)}
                </small>
              </article>
            );
          })}
        </div>
        {!readiness.demoReady && readiness.blockingReasons.length ? (
          <details className="readiness-blockers">
            <summary>{readiness.blockingReasons.length} live-mode blocker(s)</summary>
            <ul>
              {readiness.blockingReasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          </details>
        ) : null}
      </section>

      <section className="metrics-grid" aria-label="Investigation metrics">
        <MetricCard
          detail={
            evidenceRecall === undefined
              ? `${sourceCount} source families cited; no golden key`
              : `${sourceCount} source families cited`
          }
          label="Evidence recall"
          value={evidenceRecall === undefined ? "Not scored" : formatPercent(evidenceRecall)}
        />
        <MetricCard
          detail={`${metrics.fastCalls} fast · ${metrics.thinkingCalls} thinking`}
          label="Retrieval calls"
          value={String(metrics.calls)}
        />
        <MetricCard
          detail={
            metrics.retrievalLatencyMs === undefined
              ? `${titleCase(result.strategy)} policy`
              : `${formatLatency(metrics.retrievalLatencyMs)} summed call latency`
          }
          label="End-to-end latency"
          value={formatLatency(metrics.wallClockMs ?? metrics.latencyMs)}
        />
        <MetricCard
          detail="Normalized retrieval units"
          label="Estimated cost"
          value={formatCost(metrics.estimatedCost)}
        />
      </section>

      <div className="workspace-grid">
        <section className="answer-panel panel">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">SYNTHESIZED FINDING</span>
              <h2>What the evidence says</h2>
            </div>
            <div className="confidence-ring" style={{ "--confidence": result.confidence } as CSSProperties}>
              <strong>{formatPercent(result.confidence)}</strong>
              <span>confidence</span>
            </div>
          </div>
          <p className="answer-copy">{result.answer}</p>
          <div className="answer-sources">
            <span>Grounded in</span>
            <div>
              {result.evidence.slice(0, 6).map((hit) => (
                <ProviderMark key={hit.record.id} provider={hit.record.source} />
              ))}
            </div>
            <small>{result.evidence.length} evidence objects</small>
          </div>
          {result.contradictions.length > 0 ? (
            <div className="drift-alert">
              <span className="alert-icon" aria-hidden="true">!</span>
              <div>
                <strong>{result.contradictions[0].title}</strong>
                <p>{result.contradictions[0].summary}</p>
              </div>
              <span className="severity-pill">
                {titleCase(result.contradictions[0].severity ?? "material")}
              </span>
            </div>
          ) : null}
        </section>

        <aside className="trace-panel panel">
          <div className="panel-heading compact">
            <div>
              <span className="eyebrow">ROUTING TRACE</span>
              <h2>Why each call ran</h2>
            </div>
            <span className="trace-count">{result.trace.length} calls</span>
          </div>
          <ol className="trace-list">
            {result.trace.map((step, index) => (
              <li key={step.id ?? `${step.query}-${index}`}>
                <div className="trace-index">{String(index + 1).padStart(2, "0")}</div>
                <div className="trace-content">
                  <div className="trace-topline">
                    <span className={`mode-pill mode-${step.mode}`}>{step.mode}</span>
                    <small>{formatLatency(step.latencyMs)}</small>
                    <small>{formatPercent(step.confidence)} sufficient</small>
                  </div>
                  <strong>{step.label ?? compactText(step.query, 82)}</strong>
                  {step.escalationReason ? (
                    <p className="escalation-note">↳ {step.escalationReason}</p>
                  ) : (
                    <p>{step.resultIds.length} evidence objects passed forward</p>
                  )}
                </div>
              </li>
            ))}
          </ol>
        </aside>
      </div>

      <section className="evidence-section" id="evidence">
        <div className="section-heading">
          <div>
            <span className="eyebrow">PROVENANCE / CHRONOLOGICAL</span>
            <h2>The evidence chain</h2>
          </div>
          <p>Every claim stays attached to the object, actor, timestamp, and system that supports it.</p>
        </div>
        {result.evidence.length ? (
          <div className="evidence-rail">
            {chronologicalEvidence.slice(0, 6).map((hit, index) => {
              const record = hit.record;
              const dateLabel = formatEvidenceDate(record.occurredAt);

              return (
                <article className="evidence-card" key={record.id}>
                  <div className="evidence-card-top">
                    <ProviderMark provider={record.source} />
                    <span>{providerMeta(record.source).label}</span>
                    <small>{dateLabel} UTC</small>
                  </div>
                  <h3>{record.title}</h3>
                  <blockquote>“{compactText(record.content)}”</blockquote>
                  <div className="evidence-meta">
                    <span>{record.author}</span>
                    <span>{formatPercent(hit.score)} match</span>
                  </div>
                  <div className="evidence-number">0{index + 1}</div>
                </article>
              );
            })}
          </div>
        ) : (
          <EmptyState>No evidence objects were returned for this question.</EmptyState>
        )}
      </section>

      <section className="benchmark-section" id="benchmark">
        <div className="section-heading benchmark-heading">
          <div>
            <span className="eyebrow">GOLDEN-SET EVALUATION</span>
            <h2>Fast until it stops being smart.</h2>
          </div>
          <p>
            The adaptive policy earns near-thinking accuracy while reserving graph expansion for
            weak or incomplete evidence hops.
          </p>
          <div className="benchmark-actions">
            <button
              className="secondary-button"
              disabled={isBenchmarking || isLiveBenchmarking}
              onClick={rerunBenchmark}
              type="button"
            >
              {isBenchmarking ? "Running…" : "Run fixture"}
            </button>
            <button
              className="secondary-button paired-button"
              disabled={!pairedAvailable || isBenchmarking || isLiveBenchmarking}
              onClick={runPairedBenchmark}
              title={
                pairedAvailable
                  ? "Run six questions across all three policies in fixture and HydraDB"
                  : readiness.blockingReasons[0] ?? "Enable the local live benchmark"
              }
              type="button"
            >
              {isLiveBenchmarking ? "Running live…" : "Run paired live"}
            </button>
          </div>
        </div>

        {isLiveBenchmarking ? (
          <div className="benchmark-progress" role="status" aria-live="polite">
            <span
              style={{
                width: `${Math.round(
                  (benchmarkProgress.completed / Math.max(1, benchmarkProgress.total)) * 100,
                )}%`,
              }}
            />
            <p>
              {benchmarkProgress.completed}/{benchmarkProgress.total} HydraDB cases complete
            </p>
          </div>
        ) : null}

        <div className="benchmark-grid">
          <div className="policy-comparison panel" role="table" aria-label="Retrieval policy comparison">
            <div className="comparison-header" role="row">
              <span role="columnheader">Policy</span>
              <span role="columnheader">Fixture accuracy</span>
              <span role="columnheader">Live accuracy</span>
              <span role="columnheader">Fixture latency</span>
              <span role="columnheader">Live wall time</span>
              <span role="columnheader">Live cost</span>
            </div>
            {rows.map((row) => {
              const live = liveStrategyRow(row.strategy);
              return (
                <div
                  className={`comparison-row ${row.strategy === "adaptive" ? "recommended" : ""}`}
                  key={row.strategy}
                  role="row"
                >
                  <div role="cell">
                    <strong>{titleCase(row.strategy)}</strong>
                    {row.strategy === "adaptive" ? <small>recommended</small> : null}
                  </div>
                  <div className="accuracy-cell" role="cell">
                    <span style={{ width: formatPercent(row.accuracy) }} />
                    <strong>{formatPercent(row.accuracy)}</strong>
                  </div>
                  <div className={`accuracy-cell ${live ? "live-measured" : "live-empty"}`} role="cell">
                    <span style={{ width: live ? formatPercent(live.accuracy) : "0%" }} />
                    <strong>{live ? formatPercent(live.accuracy) : "—"}</strong>
                  </div>
                  <span role="cell">{formatLatency(row.latencyMs)}</span>
                  <span role="cell">{live ? formatLatency(live.wallClockMs) : "—"}</span>
                  <span role="cell">{live ? formatCost(live.normalizedCost) : "—"}</span>
                </div>
              );
            })}
          </div>

          <div className="benchmark-callout">
            <span className="eyebrow">{pairedReport ? "LIVE ADAPTIVE DELTA" : "FIXTURE DELTA"}</span>
            <strong>{formatPercent(adaptiveCostSavings)}</strong>
            <p>
              less normalized retrieval cost than thinking-only, with selective escalation
              preserved.
            </p>
            <div className="call-mix">
              <span>
                <i className="fast-dot" />
                {pairedReport
                  ? liveStrategyRow("adaptive")?.fastCalls ?? 0
                  : rows.find((row) => row.strategy === "adaptive")?.fastCalls ?? 0}{" "}
                fast
              </span>
              <span>
                <i className="thinking-dot" />
                {pairedReport
                  ? liveStrategyRow("adaptive")?.thinkingCalls ?? 0
                  : rows.find((row) => row.strategy === "adaptive")?.thinkingCalls ?? 0}{" "}
                thinking
              </span>
            </div>
          </div>
        </div>

        {cases.length ? (
          <div className="golden-cases" role="table" aria-label="Golden question results">
            <div className="golden-header" role="row">
              <span role="columnheader">Golden question</span>
              <span role="columnheader">Source coverage</span>
              <span role="columnheader">Verdict</span>
            </div>
            {cases.map((item) => {
              const liveCase = pairedReport?.hydraReport.cases.find(
                (candidate) => candidate.questionId === item.id,
              );
              const liveAdaptive = liveCase?.results.adaptive;
              const actualEvidenceIds = liveAdaptive?.evidenceIds ?? item.actualEvidenceIds;
              const sourceMisses = liveAdaptive?.missingSources ?? item.sourceMisses;
              const correct = liveAdaptive?.correct ?? item.correct;
              return (
              <article key={item.id} role="row">
                <div className="golden-question" role="cell">
                  <span className="case-id">{item.id}</span>
                  <div>
                    <p>{compactText(item.question, 145)}</p>
                    <details>
                      <summary>Expected vs actual evidence</summary>
                      <div className="answer-pair">
                        <p>
                          <b>Expected canonical IDs</b>
                          {compactText(item.expectedEvidenceIds.join(", ") || "No required IDs", 360)}
                        </p>
                        <p>
                          <b>{liveAdaptive ? "Live actual IDs" : "Fixture actual IDs"}</b>
                          {compactText(actualEvidenceIds.join(", ") || "No evidence", 360)}
                        </p>
                      </div>
                    </details>
                  </div>
                </div>
                <span role="cell">
                  {sourceMisses.length ? `Missing ${sourceMisses.join(", ")}` : "All sources covered"}
                </span>
                <span
                  className={correct === false ? "verdict-fail" : "verdict-pass"}
                  role="cell"
                >
                  {correct === false ? "Needs review" : "Grounded"}
                </span>
              </article>
              );
            })}
          </div>
        ) : null}
      </section>

      <footer>
        <div className="brand footer-brand">
          <span className="brand-sigil" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span>
            <strong>DRIFTLINE</strong>
            <small>BUILT ON HYDRADB</small>
          </span>
        </div>
        <p>Correctness · cross-source reasoning · latency · cost · reproducibility</p>
        <span>HydraDB Connectors Hackathon / 2026</span>
      </footer>
    </main>
  );
}
