import {
  HydraDBRequestError,
  investigateWithHydra,
} from "@/lib/hydradb";
import { getHydraReadiness } from "@/lib/hydra-readiness";
import { isLocalDevelopmentRequest } from "@/lib/local-access";
import { investigate } from "@/lib/retrieval";
import type { LiveFallbackError, RetrievalStrategy } from "@/lib/types";

const STRATEGIES = new Set<RetrievalStrategy>(["fast", "thinking", "adaptive"]);

function fixtureFallback(
  question: string,
  strategy: RetrievalStrategy,
  code: LiveFallbackError["code"],
) {
  const fallback: LiveFallbackError = { code, retryable: true };
  return Response.json({
    dataMode: "fixture-fallback",
    fallback,
    result: investigate(question, strategy),
  });
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as {
      question?: unknown;
      strategy?: unknown;
      useLiveHydra?: unknown;
    };

    const question = typeof body.question === "string" ? body.question.trim() : "";
    const strategy = STRATEGIES.has(body.strategy as RetrievalStrategy)
      ? (body.strategy as RetrievalStrategy)
      : "adaptive";

    if (question.length < 8 || question.length > 600) {
      return Response.json(
        { error: "Question must be between 8 and 600 characters." },
        { status: 400 },
      );
    }

    if (body.useLiveHydra !== true) {
      return Response.json({ dataMode: "fixture", result: investigate(question, strategy) });
    }

    if (!isLocalDevelopmentRequest(request)) {
      return Response.json(
        { error: "Live HydraDB retrieval is limited to local development." },
        { status: 403 },
      );
    }

    if (process.env.DRIFTLINE_ENABLE_LIVE !== "true") {
      return Response.json(
        { error: "Live HydraDB retrieval is disabled by local configuration." },
        { status: 409 },
      );
    }

    const readiness = await getHydraReadiness();
    if (!readiness.demoReady) {
      if (
        readiness.configured &&
        (readiness.errorCode === "HYDRA_RATE_LIMITED" ||
          readiness.errorCode === "HYDRA_UNAVAILABLE")
      ) {
        return fixtureFallback(question, strategy, readiness.errorCode);
      }
      return Response.json(
        {
          error: "Live HydraDB retrieval is not ready.",
          blockingReasons: readiness.blockingReasons,
        },
        { status: readiness.authenticated ? 409 : 503 },
      );
    }

    try {
      const result = await investigateWithHydra(question, strategy);
      return Response.json({ dataMode: "hydradb", result });
    } catch (error) {
      if (error instanceof HydraDBRequestError) {
        if (error.status === 401 || error.status === 403) {
          return Response.json(
            { error: "HydraDB authentication or authorization failed." },
            { status: error.status },
          );
        }
        if (error.status === 429 || error.status === 503) {
          return fixtureFallback(
            question,
            strategy,
            error.status === 429 ? "HYDRA_RATE_LIMITED" : "HYDRA_UNAVAILABLE",
          );
        }
      }
      return Response.json(
        { error: "Live HydraDB retrieval failed. Check the local server logs." },
        { status: 502 },
      );
    }
  } catch (error) {
    if (error instanceof SyntaxError) {
      return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return Response.json({ error: "Investigation failed." }, { status: 500 });
  }
}
