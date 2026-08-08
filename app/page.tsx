import { DriftlineApp } from "@/components/driftline-app";
import { runBenchmark } from "@/lib/benchmark";
import { DEFAULT_QUESTION } from "@/lib/fixtures";
import { getHydraReadiness } from "@/lib/hydra-readiness";
import { investigate } from "@/lib/retrieval";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const readinessPromise =
    process.env.NODE_ENV === "production"
      ? getHydraReadiness({ force: true, environment: {} })
      : getHydraReadiness();
  const [initialResult, initialBenchmark, initialReadiness] = await Promise.all([
    Promise.resolve(investigate(DEFAULT_QUESTION, "adaptive")),
    Promise.resolve(runBenchmark()),
    readinessPromise,
  ]);

  return (
    <DriftlineApp
      defaultQuestion={DEFAULT_QUESTION}
      initialBenchmark={initialBenchmark}
      initialReadiness={initialReadiness}
      initialResult={initialResult}
    />
  );
}
