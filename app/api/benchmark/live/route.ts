import { getHydraReadiness } from "@/lib/hydra-readiness";
import {
  LiveBenchmarkError,
  assertLiveBenchmarkAccess,
  runPairedBenchmark,
  safeBenchmarkFailure,
  type LiveBenchmarkEvent,
} from "@/lib/live-benchmark";

export const dynamic = "force-dynamic";

function accessDenied(error: unknown): Response {
  const failure = safeBenchmarkFailure(error);
  const status = error instanceof LiveBenchmarkError ? error.status : 403;
  return Response.json(
    { error: failure.message, code: failure.code },
    {
      status,
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}

export async function POST(request: Request): Promise<Response> {
  try {
    assertLiveBenchmarkAccess({ request });
  } catch (error) {
    return accessDenied(error);
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const emit = (event: LiveBenchmarkEvent) => {
        controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };

      void runPairedBenchmark({ getReadiness: getHydraReadiness, emit })
        .catch(() => {
          // runPairedBenchmark emits a sanitized run_failed event. Raw HydraDB
          // failures never cross the route boundary.
        })
        .finally(() => controller.close());
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store, max-age=0",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
