import { describe, expect, it } from "vitest";

import { GOLDEN_QUESTIONS } from "../src/lib/fixtures";
import {
  LIVE_BENCHMARK_TOTAL_CASES,
  LiveBenchmarkError,
  assertLiveBenchmarkAccess,
  evaluateLiveBenchmarkAcceptance,
  renderPairedBenchmarkMarkdown,
  runPairedBenchmark,
  sanitizeReadinessSnapshot,
  serializePairedBenchmarkReport,
  type LiveBenchmarkEvent,
} from "../src/lib/live-benchmark";
import { investigate } from "../src/lib/retrieval";
import type { RetrievalStrategy } from "../src/lib/types";

const READY = {
  demoReady: true,
  blockingReasons: [],
  configured: true,
  authenticated: true,
  database: "driftline-hackathon",
  collection: "incident-forensics",
  nativeReadyConnectorCount: 4,
};

function deterministicClock() {
  let tick = 0;
  return () => {
    tick += 10;
    return tick;
  };
}

describe("live paired benchmark", () => {
  it("runs six questions by three strategies sequentially and emits ordered events", async () => {
    const events: LiveBenchmarkEvent[] = [];
    const calls: Array<{ question: string; strategy: RetrievalStrategy }> = [];
    let active = 0;
    let maxActive = 0;

    const report = await runPairedBenchmark({
      getReadiness: async () => READY,
      runId: () => "run-sequential",
      now: () => new Date("2026-08-01T18:00:00.000Z"),
      monotonicNow: deterministicClock(),
      async investigate(question, strategy) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        calls.push({ question, strategy });
        await Promise.resolve();
        const result = investigate(question, strategy);
        active -= 1;
        return result;
      },
      emit(event) {
        events.push(event);
      },
    });

    expect(LIVE_BENCHMARK_TOTAL_CASES).toBe(18);
    expect(calls).toHaveLength(18);
    expect(maxActive).toBe(1);
    expect(calls.slice(0, 3).map((item) => item.strategy)).toEqual([
      "fast",
      "thinking",
      "adaptive",
    ]);
    expect(calls[3]?.question).toBe(GOLDEN_QUESTIONS[1].question);
    expect(events.map((event) => event.type)).toEqual([
      "run_started",
      ...Array.from({ length: 18 }, () => "case_completed"),
      "run_completed",
    ]);
    expect(
      events
        .filter((event) => event.type === "case_completed")
        .map((event) => event.sequence),
    ).toEqual(Array.from({ length: 18 }, (_, index) => index + 1));
    expect(report.runId).toBe("run-sequential");
    expect(report.fixtureReport.cases).toHaveLength(6);
    expect(report.hydraReport.cases).toHaveLength(6);
    expect(report.strategyDeltas).toHaveLength(3);
    expect(report.hydraReport.strategies.every((row) => row.total === 6)).toBe(
      true,
    );
    expect(report.hydraReport.strategies.every((row) => row.wallClockMs === 10)).toBe(
      true,
    );
    expect(evaluateLiveBenchmarkAcceptance(report)).toEqual({ passed: true, reasons: [] });
  });

  it("does not run cases when HydraDB readiness is blocked", async () => {
    const events: LiveBenchmarkEvent[] = [];
    let calls = 0;

    await expect(
      runPairedBenchmark({
        getReadiness: async () => ({
          ...READY,
          demoReady: false,
          blockingReasons: ["Three native connectors are still syncing."],
        }),
        runId: () => "run-not-ready",
        async investigate(question, strategy) {
          calls += 1;
          return investigate(question, strategy);
        },
        emit(event) {
          events.push(event);
        },
      }),
    ).rejects.toMatchObject({ code: "HYDRA_NOT_READY", status: 409 });

    expect(calls).toBe(0);
    expect(events.map((event) => event.type)).toEqual([
      "run_started",
      "run_failed",
    ]);
    expect(events[1]).toMatchObject({
      type: "run_failed",
      completedCases: 0,
      failure: { code: "HYDRA_NOT_READY" },
    });
  });

  it("streams only sanitized failure details when a live call fails", async () => {
    const events: LiveBenchmarkEvent[] = [];
    const secret = "xoxb-do-not-stream-this";

    await expect(
      runPairedBenchmark({
        getReadiness: async () => ({
          ...READY,
          apiKey: secret,
          rawError: `Bearer ${secret} response body`,
        }),
        runId: () => "run-failure",
        async investigate() {
          throw new Error(`Bearer ${secret} raw evidence body`);
        },
        emit(event) {
          events.push(event);
        },
      }),
    ).rejects.toMatchObject({ code: "BENCHMARK_FAILED" });

    const serialized = JSON.stringify(events);
    expect(events.map((event) => event.type)).toEqual([
      "run_started",
      "run_failed",
    ]);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("raw evidence body");
    expect(serialized).not.toContain("apiKey");
    expect(serialized).not.toContain("rawError");
    expect(events[1]).toMatchObject({
      type: "run_failed",
      failure: {
        code: "BENCHMARK_FAILED",
        message:
          "The live benchmark failed. Check the local server logs and HydraDB readiness.",
      },
    });
  });

  it("produces sanitized JSON and Markdown artifacts without answers or bodies", async () => {
    const secret = "ghp_never_write_this";
    const report = await runPairedBenchmark({
      getReadiness: async () => ({
        ...READY,
        token: secret,
        sourceStates: { slack: { state: "ready" } },
      }),
      runId: () => "run-artifacts",
      now: () => new Date("2026-08-01T18:00:00.000Z"),
      monotonicNow: deterministicClock(),
      async investigate(question, strategy) {
        return investigate(question, strategy);
      },
    });

    const json = serializePairedBenchmarkReport(report);
    const markdown = renderPairedBenchmarkMarkdown(report);
    expect(json).not.toContain(secret);
    expect(json).not.toContain('"answer"');
    expect(json).not.toContain('"content"');
    expect(markdown).not.toContain(secret);
    expect(markdown).toContain("# Driftline paired HydraDB benchmark");
    expect(markdown).toContain("| adaptive |");
  });

  it("fails the recording gate when adaptive live recall drops below 90%", async () => {
    const report = await runPairedBenchmark({
      getReadiness: async () => READY,
      runId: () => "run-threshold",
      monotonicNow: deterministicClock(),
      async investigate(question, strategy) {
        return investigate(question, strategy);
      },
    });
    const adaptive = report.hydraReport.strategies.find(
      (item) => item.strategy === "adaptive",
    );
    if (!adaptive) throw new Error("Adaptive summary missing from test report.");
    adaptive.evidenceRecall = 0.899;

    expect(evaluateLiveBenchmarkAcceptance(report)).toEqual({
      passed: false,
      reasons: ["Adaptive live evidence recall is below 90%."],
    });
    expect(renderPairedBenchmarkMarkdown(report)).toContain("Acceptance: failed");
  });
});

describe("live benchmark access and redaction", () => {
  it("requires an explicit development-only localhost opt-in", () => {
    expect(() =>
      assertLiveBenchmarkAccess({
        env: {
          NODE_ENV: "development",
          DRIFTLINE_ENABLE_LIVE_BENCHMARK: "true",
        },
        requestUrl: "http://localhost:3000/api/benchmark/live",
      }),
    ).not.toThrow();

    expect(() =>
      assertLiveBenchmarkAccess({
        env: {
          NODE_ENV: "production",
          DRIFTLINE_ENABLE_LIVE_BENCHMARK: "true",
        },
      }),
    ).toThrowError(
      expect.objectContaining<Partial<LiveBenchmarkError>>({
        code: "PRODUCTION_FORBIDDEN",
      }),
    );
    expect(() =>
      assertLiveBenchmarkAccess({ env: { NODE_ENV: "development" } }),
    ).toThrowError(
      expect.objectContaining<Partial<LiveBenchmarkError>>({
        code: "BENCHMARK_DISABLED",
      }),
    );
    expect(() =>
      assertLiveBenchmarkAccess({
        env: {
          NODE_ENV: "development",
          DRIFTLINE_ENABLE_LIVE_BENCHMARK: "true",
        },
        requestUrl: "https://demo.example.com/api/benchmark/live",
      }),
    ).toThrowError(
      expect.objectContaining<Partial<LiveBenchmarkError>>({
        code: "LOCAL_ONLY",
      }),
    );

    expect(() =>
      assertLiveBenchmarkAccess({
        env: {
          NODE_ENV: "development",
          DRIFTLINE_ENABLE_LIVE_BENCHMARK: "true",
        },
        request: new Request("http://127.0.0.1:3000/api/benchmark/live", {
          method: "POST",
          headers: { Origin: "http://127.0.0.1:3001" },
        }),
      }),
    ).toThrowError(
      expect.objectContaining<Partial<LiveBenchmarkError>>({
        code: "LOCAL_ONLY",
      }),
    );
  });

  it("removes sensitive readiness keys and replaces embedded secrets", () => {
    const snapshot = sanitizeReadinessSnapshot(
      {
        demoReady: true,
        blockingReasons: ["Safe blocker"],
        apiKey: "do-not-copy",
        nested: {
          authorization: "Bearer do-not-copy",
          message: "Failed while using do-not-copy",
        },
      },
      { HYDRADB_API_KEY: "do-not-copy" },
    );

    expect(snapshot).toMatchObject({
      demoReady: true,
      blockingReasons: ["Safe blocker"],
      nested: { message: "Failed while using [REDACTED]" },
    });
    expect(JSON.stringify(snapshot)).not.toContain("do-not-copy");
  });
});
