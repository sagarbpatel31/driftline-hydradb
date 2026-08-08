import { describe, expect, it, vi } from "vitest";

import { DEFAULT_QUESTION, GOLDEN_QUESTIONS } from "../src/lib/fixtures";
import {
  createHydraDBClient,
  HydraDBConfigurationError,
  HydraDBRequestError,
  investigateWithHydra,
  normalizeHydraEvidence,
} from "../src/lib/hydradb";
import type { HydraDBClient, HydraQueryData } from "../src/lib/hydradb";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function stubClient(
  recall: HydraDBClient["fullRecall"]
): HydraDBClient {
  return {
    fullRecall: recall,
    async getProviderCatalog() {
      return [];
    },
    async listConnectors() {
      return [];
    },
    async getConnector() {
      return {};
    },
    async listConnectorResources() {
      return [];
    },
    async listContext() {
      return { sources: [], total: 0 };
    },
    async ingestAppKnowledge() {
      return { results: [] };
    },
    async ingestFile() {
      return { results: [] };
    },
    async ingestFixtureCorpus() {
      return { results: [], batches: 0 };
    },
    async getContextStatus() {
      return { statuses: [] };
    },
  };
}

describe("HydraDB v2 read client", () => {
  it.each([429, 503])("retries a transient %s exactly once for a read query", async (status) => {
    let calls = 0;
    const client = createHydraDBClient({
      apiKey: "test-key",
      database: "driftline",
      collection: "live",
      baseUrl: "https://hydra.example.test",
      fetchImpl: async () => {
        calls += 1;
        return calls === 1
          ? jsonResponse(
              { success: false, data: null, error: { code: "TEMP", message: "retry" } },
              status
            )
          : jsonResponse({ success: true, data: { chunks: [] }, error: null });
      },
    });

    await expect(client.fullRecall("checkout regression", { mode: "fast" })).resolves.toEqual({
      chunks: [],
    });
    expect(calls).toBe(2);
  });

  it.each([401, 403])("does not retry an authentication failure (%s)", async (status) => {
    let calls = 0;
    const client = createHydraDBClient({
      apiKey: "test-key",
      database: "driftline",
      collection: "live",
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse(
          { success: false, data: null, error: { code: "AUTH", message: "denied" } },
          status
        );
      },
    });

    await expect(client.listConnectors()).rejects.toMatchObject({ status });
    expect(calls).toBe(1);
  });

  it("parses the documented detail error shape into the typed client error", async () => {
    const client = createHydraDBClient({
      apiKey: "test-key",
      database: "driftline",
      collection: "live",
      fetchImpl: async () =>
        jsonResponse(
          {
            detail: {
              message: "provider authentication failed upstream",
              error_code: "CONNECTOR_AUTH_FAILED",
            },
          },
          403
        ),
    });

    await expect(client.listConnectors()).rejects.toMatchObject({
      name: "HydraDBRequestError",
      status: 403,
      code: "CONNECTOR_AUTH_FAILED",
      message: "provider authentication failed upstream",
    });
  });

  it("puts all file provenance in the matching v2 document_metadata entry", async () => {
    let requestBody: FormData | undefined;
    const client = createHydraDBClient({
      apiKey: "test-key",
      database: "driftline",
      collection: "live",
      fetchImpl: async (_input, init) => {
        requestBody = init?.body as FormData;
        return jsonResponse({ success: true, data: { results: [] }, error: null });
      },
    });

    await client.ingestFile({
      file: new Blob(["# Checkout ADR"], { type: "text/markdown" }),
      filename: "adr-027.md",
      id: "document-adr-027",
      title: "ADR-027",
      relations: ["github-pr-1842"],
      metadata: { content_type: "text/markdown" },
      additionalMetadata: {
        fixture_id: "document-adr-027",
        seed_id: "driftline-inc-482-v1",
        ingestion_path: "document_upload_v1",
        fixture_actor: "Demo Architecture Narrator",
      },
    });

    expect(requestBody).toBeInstanceOf(FormData);
    expect(requestBody?.has("metadata")).toBe(false);
    expect(requestBody?.has("additional_metadata")).toBe(false);
    const documentMetadata = JSON.parse(
      String(requestBody?.get("document_metadata"))
    ) as Array<Record<string, unknown>>;
    expect(documentMetadata).toEqual([
      {
        content_type: "text/markdown",
        fixture_id: "document-adr-027",
        seed_id: "driftline-inc-482-v1",
        ingestion_path: "document_upload_v1",
        fixture_actor: "Demo Architecture Narrator",
        id: "document-adr-027",
        title: "ADR-027",
        relations: { ids: ["github-pr-1842"] },
      },
    ]);
  });

  it("uses the documented provider, connector, resource, context, and status paths", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const client = createHydraDBClient({
      apiKey: "test-key",
      database: "driftline",
      collection: "live",
      baseUrl: "https://hydra.example.test",
      fetchImpl: async (input, init) => {
        const url = String(input);
        requests.push({ url, init });
        if (url.includes("/connectors/providers")) {
          return jsonResponse({ providers: [{ id: "slack", available: true }] });
        }
        if (url.endsWith("/connectors")) {
          return jsonResponse({ connectors: [{ connector_id: "conn-1", provider: "slack" }] });
        }
        if (url.endsWith("/connectors/conn-1/resources")) {
          return jsonResponse({ resources: [{ resource_id: "channel-1" }] });
        }
        if (url.endsWith("/connectors/conn-1")) {
          return jsonResponse({ connector_id: "conn-1", provider: "slack" });
        }
        if (url.endsWith("/context/list")) {
          return jsonResponse({
            success: true,
            data: { inner: { sources: [{ id: "doc-1" }], total: 1 } },
            error: null,
          });
        }
        return jsonResponse({ success: true, data: { statuses: [] }, error: null });
      },
    });

    await expect(client.getProviderCatalog()).resolves.toHaveLength(1);
    await expect(client.listConnectors()).resolves.toHaveLength(1);
    await expect(client.getConnector("conn-1")).resolves.toMatchObject({ provider: "slack" });
    await expect(client.listConnectorResources("conn-1")).resolves.toHaveLength(1);
    await expect(client.listContext()).resolves.toMatchObject({ total: 1 });
    await client.getContextStatus(["doc-1"]);

    expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
      "/connectors/providers",
      "/connectors",
      "/connectors/conn-1",
      "/connectors/conn-1/resources",
      "/context/list",
      "/context/status",
    ]);
    const listBody = JSON.parse(String(requests[4].init?.body)) as Record<string, unknown>;
    expect(listBody).toMatchObject({
      database: "driftline",
      collection: "live",
      type: "knowledge",
    });
  });

  it("rejects a malformed v2 envelope without exposing a false success", async () => {
    const client = createHydraDBClient({
      apiKey: "test-key",
      database: "driftline",
      collection: "live",
      fetchImpl: async () => jsonResponse({ success: true }),
    });
    await expect(client.fullRecall("checkout", { mode: "fast" })).rejects.toBeInstanceOf(
      HydraDBRequestError
    );
  });

  it.each([undefined, null, { not: "an array" }])(
    "rejects malformed official query chunks (%s)",
    async (chunks) => {
      const client = createHydraDBClient({
        apiKey: "test-key",
        database: "driftline",
        collection: "live",
        fetchImpl: async () =>
          jsonResponse({ success: true, data: { chunks }, error: null }),
      });
      await expect(client.fullRecall("checkout", { mode: "fast" })).rejects.toMatchObject({
        status: 502,
      });
    }
  );

  it("fails closed on malformed connector, resource, context-list, and status arrays", async () => {
    const malformedPayloads = new Map<string, unknown>([
      ["/connectors", { connectors: null }],
      ["/connectors/conn-1/resources", { resources: {} }],
      ["/context/list", { success: true, data: { inner: { sources: null } }, error: null }],
      ["/context/status", { success: true, data: { statuses: "completed" }, error: null }],
    ]);
    const client = createHydraDBClient({
      apiKey: "test-key",
      database: "driftline",
      collection: "live",
      baseUrl: "https://hydra.example.test",
      fetchImpl: async (input) => {
        const pathname = new URL(String(input)).pathname;
        return jsonResponse(malformedPayloads.get(pathname));
      },
    });

    await expect(client.listConnectors()).rejects.toMatchObject({ status: 502 });
    await expect(client.listConnectorResources("conn-1")).rejects.toMatchObject({ status: 502 });
    await expect(client.listContext()).rejects.toMatchObject({ status: 502 });
    await expect(client.getContextStatus(["document-adr-027"])).rejects.toMatchObject({
      status: 502,
    });
  });
});

describe("HydraDB evidence normalization", () => {
  it("canonicalizes an explicit fixture marker while retaining native provenance", () => {
    const normalized = normalizeHydraEvidence({
      chunks: [
        {
          source_id: "slack-native-1712",
          title: "Root cause update [fixture_id=slack-root-cause-0954]",
          chunk_content:
            "fixture_id: slack-root-cause-0954\nThe PaymentIntent kept the stale amount.",
          relevancy_score: 0.91,
          additional_metadata: {
            provider: "slack",
            user_name: "Demo Incident Narrator",
            ts: "1784282040",
            permalink: "https://slack.example.test/archives/C1/p1712",
          },
        },
      ],
    });

    expect(normalized.quarantined).toEqual([]);
    expect(normalized.evidence[0].record).toEqual(
      expect.objectContaining({
        id: "slack-root-cause-0954",
        source: "slack",
        author: "Demo Incident Narrator",
        url: "https://slack.example.test/archives/C1/p1712",
      })
    );
    expect(normalized.evidence[0].record.metadata).toMatchObject({
      fixture_id: "slack-root-cause-0954",
      native_id: "slack-native-1712",
      native_url: "https://slack.example.test/archives/C1/p1712",
    });
  });

  it("uses provider-specific fields before the generic fallback", () => {
    const normalized = normalizeHydraEvidence({
      chunks: [
        {
          source_id: "github-native-pr-1842",
          chunk_content: "Introduced parallel PaymentIntent creation.",
          additional_metadata: {
            provider: "github",
            title: "PR 1842",
            author: { login: "demo-author" },
            html_url: "https://github.example.test/pull/1842",
            merged_at: "2026-07-17T08:42:00Z",
          },
        },
      ],
    });

    expect(normalized.evidence[0].record).toMatchObject({
      id: "github-native-pr-1842",
      source: "github",
      author: "demo-author",
      url: "https://github.example.test/pull/1842",
      occurredAt: "2026-07-17T08:42:00.000Z",
    });
  });

  it("links an official v2 chunk id to SourceInfo and preserves native provenance", () => {
    const normalized = normalizeHydraEvidence({
      chunks: [
        {
          id: "HydraDoc-slack-0954",
          chunk_uuid: "chunk-0954-0",
          chunk_content: "The native incident trace identified amount_mismatch.",
          relevancy_score: 0.97,
        },
      ],
      sources: [
        {
          id: "HydraDoc-slack-0954",
          app_external_id: "1712.095400",
          app_kind: "message",
          app_provider: "slack",
          title: "Native Slack root-cause update",
          url: "https://slack.example.test/archives/C1/p1712095400",
          timestamp: "2026-07-17T09:54:08Z",
          additional_metadata: {
            fixture_id: "slack-root-cause-0954",
            author: "Native Demo Author",
          },
        },
      ],
    });

    expect(normalized.quarantined).toEqual([]);
    expect(normalized.evidence[0].record).toMatchObject({
      id: "slack-root-cause-0954",
      source: "slack",
      kind: "message",
      title: "Native Slack root-cause update",
      author: "Native Demo Author",
      occurredAt: "2026-07-17T09:54:08.000Z",
      url: "https://slack.example.test/archives/C1/p1712095400",
      metadata: {
        hydra_source_id: "HydraDoc-slack-0954",
        native_id: "1712.095400",
        app_external_id: "1712.095400",
        native_url: "https://slack.example.test/archives/C1/p1712095400",
        native_author: "Native Demo Author",
        native_occurred_at: "2026-07-17T09:54:08.000Z",
      },
    });
    expect(normalized.evidence[0].record.url).not.toContain("example.local");
  });

  it("quarantines chunks without a source identity or stable citation", () => {
    const normalized = normalizeHydraEvidence({
      chunks: [
        { chunk_id: "unknown-1", chunk_content: "Unattributed text" },
        {
          chunk_content: "Slack-like text without a stable source ID or URL",
          additional_metadata: { provider: "slack" },
        },
      ],
    });

    expect(normalized.evidence).toEqual([]);
    expect(normalized.quarantined).toEqual([
      { nativeId: "unknown-1", reason: "missing-source-identity" },
      { reason: "missing-stable-citation" },
    ]);
  });

  it("uses fixture markers only for canonical scoring, never native provenance", () => {
    const normalized = normalizeHydraEvidence({
      chunks: [
        {
          source_id: "slack-root-cause-0954",
          chunk_content: "fixture_id=slack-root-cause-0954",
        },
        {
          source_id: "slack-root-cause-0954",
          source_type: "slack",
          chunk_content: "fixture_id=slack-root-cause-0954",
          additional_metadata: { app_provider: "slack" },
        },
        {
          source_id: "provider-message-0954",
          source_type: "slack",
          chunk_content: "fixture_id=slack-root-cause-0954\nNative text only.",
          additional_metadata: {
            app_provider: "slack",
            source_record_id: "provider-message-0954",
          },
        },
      ],
    });

    expect(normalized.quarantined).toEqual([
      { nativeId: "slack-root-cause-0954", reason: "missing-source-identity" },
      { nativeId: "slack-root-cause-0954", reason: "missing-stable-citation" },
    ]);
    expect(normalized.evidence).toHaveLength(1);
    expect(normalized.evidence[0].record).toMatchObject({
      id: "slack-root-cause-0954",
      source: "slack",
      title: "slack evidence 3",
      author: "slack",
      occurredAt: "1970-01-01T00:00:00.000Z",
      url: "",
      metadata: {
        native_id: "provider-message-0954",
      },
    });
    expect(normalized.evidence[0].record.title).not.toContain("Request trace confirms");
  });

  it("quarantines a canonical marker whose independent provider identity conflicts", () => {
    const normalized = normalizeHydraEvidence({
      chunks: [
        {
          source_id: "native-github-record",
          source_type: "github",
          chunk_content: "fixture_id=slack-root-cause-0954",
          additional_metadata: {
            app_provider: "github",
            source_record_id: "native-github-record",
          },
        },
      ],
    });
    expect(normalized.evidence).toEqual([]);
    expect(normalized.quarantined).toEqual([
      { nativeId: "native-github-record", reason: "source-identity-conflict" },
    ]);
  });
});

describe("live retrieval policies", () => {
  it("throws a typed sanitized configuration error instead of invoking fixtures", async () => {
    vi.stubEnv("HYDRADB_API_KEY", "");
    vi.stubEnv("HYDRADB_DATABASE", "");
    vi.stubEnv("HYDRADB_COLLECTION", "");
    try {
      await expect(investigateWithHydra(DEFAULT_QUESTION, "adaptive")).rejects.toEqual(
        expect.objectContaining({
          name: "HydraDBConfigurationError",
          status: 503,
          code: "HYDRA_NOT_CONFIGURED",
          message: "HydraDB live retrieval is not configured.",
        })
      );
      await expect(investigateWithHydra(DEFAULT_QUESTION, "adaptive")).rejects.toBeInstanceOf(
        HydraDBConfigurationError
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("runs thinking once per golden hop with bounded concurrency", async () => {
    let active = 0;
    let maxActive = 0;
    const calls: string[] = [];
    const client = stubClient(async (query, options): Promise<HydraQueryData> => {
      calls.push(`${options?.mode}:${query}`);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
      return { chunks: [] };
    });

    const result = await investigateWithHydra(DEFAULT_QUESTION, "thinking", client);
    expect(calls).toHaveLength(GOLDEN_QUESTIONS[0].hops.length);
    expect(calls.every((call) => call.startsWith("thinking:"))).toBe(true);
    expect(maxActive).toBeLessThanOrEqual(3);
    expect(result.metrics.retrievalLatencyMs).toBe(result.metrics.latencyMs);
    expect(result.metrics.wallClockMs).toBeGreaterThan(0);
  });

  it("runs adaptive fast probes per hop and escalates only weak hops", async () => {
    const modes: string[] = [];
    const client = stubClient(async (query, options) => {
      modes.push(options?.mode ?? "thinking");
      if (options?.mode === "fast" && query.includes("PR 1842")) {
        return {
          chunks: [
            {
              source_id: "provider-github-pr-1842",
              source_type: "github",
              chunk_content: "fixture_id=github-pr-1842",
              relevancy_score: 0.99,
              additional_metadata: {
                app_provider: "github",
                source_record_id: "provider-github-pr-1842",
              },
            },
          ],
        };
      }
      return { chunks: [] };
    });

    const result = await investigateWithHydra(DEFAULT_QUESTION, "adaptive", client);
    expect(modes.filter((mode) => mode === "fast")).toHaveLength(
      GOLDEN_QUESTIONS[0].hops.length
    );
    expect(modes.filter((mode) => mode === "thinking")).toHaveLength(2);
    expect(result.metrics.fastCalls).toBe(3);
    expect(result.metrics.thinkingCalls).toBe(2);
  });

  it("uses planned hops for non-golden thinking and adaptive questions", async () => {
    const question = "Find the checkout rollback and explain the recovery evidence";
    const thinkingModes: string[] = [];
    const adaptiveModes: string[] = [];
    const thinkingClient = stubClient(async (_query, options) => {
      thinkingModes.push(options?.mode ?? "thinking");
      return { chunks: [] };
    });
    const adaptiveClient = stubClient(async (_query, options) => {
      adaptiveModes.push(options?.mode ?? "thinking");
      return { chunks: [] };
    });

    await investigateWithHydra(question, "thinking", thinkingClient);
    await investigateWithHydra(question, "adaptive", adaptiveClient);

    expect(thinkingModes).toEqual(["thinking", "thinking"]);
    expect(adaptiveModes.filter((mode) => mode === "fast")).toHaveLength(2);
    expect(adaptiveModes.filter((mode) => mode === "thinking")).toHaveLength(2);
  });
});
