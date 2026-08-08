import { getHydraReadiness } from "@/lib/hydra-readiness";
import { isLocalDevelopmentRequest } from "@/lib/local-access";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (!isLocalDevelopmentRequest(request)) {
    return Response.json(
      { error: "HydraDB readiness is limited to local development." },
      { status: 403, headers: { "Cache-Control": "private, no-store, max-age=0" } },
    );
  }
  const readiness = await getHydraReadiness({ force: true });
  return Response.json(readiness, {
    headers: {
      "Cache-Control": "private, no-store, max-age=0",
    },
  });
}
