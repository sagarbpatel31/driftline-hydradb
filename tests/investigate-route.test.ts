import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fakes = vi.hoisted(() => {
  class MockHydraDBRequestError extends Error {
    readonly status: number;
    readonly code?: string;

    constructor(message: string, status: number, code?: string) {
      super(message);
      this.status = status;
      this.code = code;
    }
  }

  return {
    HydraDBRequestError: MockHydraDBRequestError,
    getHydraReadiness: vi.fn(),
    investigate: vi.fn(),
    investigateWithHydra: vi.fn(),
  };
});

vi.mock("@/lib/hydradb", () => ({
  HydraDBRequestError: fakes.HydraDBRequestError,
  investigateWithHydra: fakes.investigateWithHydra,
}));

vi.mock("@/lib/hydra-readiness", () => ({
  getHydraReadiness: fakes.getHydraReadiness,
}));

vi.mock("@/lib/retrieval", () => ({ investigate: fakes.investigate }));

vi.mock("@/lib/local-access", () => ({
  isLocalDevelopmentRequest: (request: string | Request) =>
    ["localhost", "127.0.0.1", "::1"].includes(
      new URL(typeof request === "string" ? request : request.url).hostname,
    ),
}));

import { POST } from "../app/api/investigate/route";

const fixtureResult = { answer: "fixture" };
const liveResult = { answer: "live" };

function request(body: unknown, url = "http://localhost:3000/api/investigate"): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function ready(overrides: Record<string, unknown> = {}) {
  return {
    authenticated: true,
    blockingReasons: [],
    configured: true,
    demoReady: true,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.DRIFTLINE_ENABLE_LIVE = "true";
  fakes.investigate.mockReturnValue(fixtureResult);
  fakes.investigateWithHydra.mockResolvedValue(liveResult);
  fakes.getHydraReadiness.mockResolvedValue(ready());
});

afterEach(() => {
  delete process.env.DRIFTLINE_ENABLE_LIVE;
});

describe("POST /api/investigate live boundary", () => {
  it("keeps explicit fixture requests local", async () => {
    const response = await POST(
      request({ question: "What caused checkout drift?", strategy: "adaptive", useLiveHydra: false }),
    );
    expect(await response.json()).toEqual({ dataMode: "fixture", result: fixtureResult });
    expect(fakes.getHydraReadiness).not.toHaveBeenCalled();
    expect(fakes.investigateWithHydra).not.toHaveBeenCalled();
  });

  it("does not disguise a disabled live configuration as fixture success", async () => {
    process.env.DRIFTLINE_ENABLE_LIVE = "false";
    const response = await POST(
      request({ question: "What caused checkout drift?", useLiveHydra: true }),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Live HydraDB retrieval is disabled by local configuration.",
    });
  });

  it("rejects live retrieval outside localhost", async () => {
    const response = await POST(
      request(
        { question: "What caused checkout drift?", useLiveHydra: true },
        "https://driftline.example/api/investigate",
      ),
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "Live HydraDB retrieval is limited to local development.",
    });
    expect(fakes.getHydraReadiness).not.toHaveBeenCalled();
  });

  it("returns sanitized readiness blockers instead of running early", async () => {
    fakes.getHydraReadiness.mockResolvedValue(
      ready({ demoReady: false, blockingReasons: ["All five sources must be searchable."] }),
    );
    const response = await POST(
      request({ question: "What caused checkout drift?", useLiveHydra: true }),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: "Live HydraDB retrieval is not ready.",
      blockingReasons: ["All five sources must be searchable."],
    });
    expect(fakes.investigateWithHydra).not.toHaveBeenCalled();
  });

  it("returns a HydraDB result after readiness passes", async () => {
    const response = await POST(
      request({ question: "What caused checkout drift?", strategy: "thinking", useLiveHydra: true }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ dataMode: "hydradb", result: liveResult });
    expect(fakes.investigateWithHydra).toHaveBeenCalledWith(
      "What caused checkout drift?",
      "thinking",
    );
  });

  it.each([
    [429, "HYDRA_RATE_LIMITED"],
    [503, "HYDRA_UNAVAILABLE"],
  ])("labels fixture fallback after a retried %s failure", async (status, code) => {
    fakes.investigateWithHydra.mockRejectedValue(
      new fakes.HydraDBRequestError("raw upstream error", status),
    );
    const response = await POST(
      request({ question: "What caused checkout drift?", useLiveHydra: true }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      dataMode: "fixture-fallback",
      fallback: { code, retryable: true },
      result: fixtureResult,
    });
  });

  it("labels fallback when a readiness read exhausts its transient retry", async () => {
    fakes.getHydraReadiness.mockResolvedValue(
      ready({
        authenticated: false,
        blockingReasons: ["HydraDB authentication could not be verified."],
        demoReady: false,
        errorCode: "HYDRA_UNAVAILABLE",
      }),
    );
    const response = await POST(
      request({ question: "What caused checkout drift?", useLiveHydra: true }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      dataMode: "fixture-fallback",
      fallback: { code: "HYDRA_UNAVAILABLE", retryable: true },
      result: fixtureResult,
    });
    expect(fakes.investigateWithHydra).not.toHaveBeenCalled();
  });

  it.each([401, 403])("never conceals an authorization failure (%s)", async (status) => {
    fakes.investigateWithHydra.mockRejectedValue(
      new fakes.HydraDBRequestError("token and raw upstream detail", status),
    );
    const response = await POST(
      request({ question: "What caused checkout drift?", useLiveHydra: true }),
    );
    expect(response.status).toBe(status);
    const payload = await response.json();
    expect(payload).toEqual({ error: "HydraDB authentication or authorization failed." });
    expect(JSON.stringify(payload)).not.toContain("raw upstream");
    expect(fakes.investigate).not.toHaveBeenCalled();
  });

  it("rejects malformed JSON without leaking parser details", async () => {
    const response = await POST(
      new Request("http://localhost:3000/api/investigate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not-json",
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Request body must be valid JSON." });
  });
});
