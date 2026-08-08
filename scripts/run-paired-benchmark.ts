import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { loadLocalEnvironment } from "./env";

async function main(): Promise<void> {
  await loadLocalEnvironment({ files: [".env.local"] });
  const [{ getHydraReadiness }, benchmark] = await Promise.all([
    import("../src/lib/hydra-readiness"),
    import("../src/lib/live-benchmark"),
  ]);

  benchmark.assertLiveBenchmarkAccess();
  const report = await benchmark.runPairedBenchmark({
    getReadiness: getHydraReadiness,
    emit(event) {
      if (event.type === "run_started") {
        console.log(
          `Driftline live benchmark ${event.runId}: ${event.totalCases} sequential cases`,
        );
      } else if (event.type === "case_completed") {
        console.log(
          `[${event.sequence}/${event.totalCases}] ${event.questionId} · ${event.strategy}`,
        );
      }
    },
  });

  const resultsDirectory = path.resolve(process.cwd(), "results");
  const jsonPath = path.join(resultsDirectory, "paired-benchmark-latest.json");
  const markdownPath = path.join(resultsDirectory, "paired-benchmark.md");
  await mkdir(resultsDirectory, { recursive: true });
  await Promise.all([
    writeFile(
      jsonPath,
      benchmark.serializePairedBenchmarkReport(report),
      "utf8",
    ),
    writeFile(
      markdownPath,
      benchmark.renderPairedBenchmarkMarkdown(report),
      "utf8",
    ),
  ]);

  console.log(`Sanitized JSON: ${path.relative(process.cwd(), jsonPath)}`);
  console.log(`Submission report: ${path.relative(process.cwd(), markdownPath)}`);
  const acceptance = benchmark.evaluateLiveBenchmarkAcceptance(report);
  if (!acceptance.passed) {
    console.error("Recording acceptance failed:");
    acceptance.reasons.forEach((reason) => console.error(`- ${reason}`));
    process.exitCode = 1;
  } else {
    console.log("Recording acceptance passed.");
  }
}

void main().catch(async (error: unknown) => {
  const { safeBenchmarkFailure } = await import("../src/lib/live-benchmark");
  const failure = safeBenchmarkFailure(error);
  console.error(`${failure.code}: ${failure.message}`);
  process.exitCode = 1;
});
