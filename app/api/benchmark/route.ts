import { runBenchmark } from "@/lib/benchmark";

export async function POST() {
  try {
    const benchmark = await Promise.resolve(runBenchmark());
    return Response.json({ benchmark });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Benchmark failed.";
    return Response.json({ error: message }, { status: 500 });
  }
}
