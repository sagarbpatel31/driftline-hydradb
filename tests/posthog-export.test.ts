import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { FIXTURE_RECORDS } from "../src/lib/fixtures";
import type {
  HydraAppKnowledgeItem,
  HydraDBClient,
  HydraIngestOptions,
} from "../src/lib/hydradb";
import {
  ingestPostHogExport,
  POSTHOG_EXPORT_INGESTION_PATH,
} from "../scripts/ingest-posthog-export";
import { SEED_ID } from "../scripts/seed/markers";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "driftline-posthog-export-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function exportClient(options: {
  objectTypes?: unknown[];
  resultsCount?: number;
  onIngest?: (
    items: HydraAppKnowledgeItem | HydraAppKnowledgeItem[],
    ingestOptions?: HydraIngestOptions,
  ) => void;
} = {}): Pick<HydraDBClient, "getProviderCatalog" | "ingestAppKnowledge"> {
  return {
    async getProviderCatalog() {
      return [
        {
          id: "posthog",
          available: true,
          indexed_object_types: options.objectTypes ?? ["events"],
        },
      ];
    },
    async ingestAppKnowledge(items, ingestOptions) {
      options.onIngest?.(items, ingestOptions);
      const count = options.resultsCount ?? (Array.isArray(items) ? items.length : 1);
      return {
        results: Array.from({ length: count }, (_, index) => ({
          id: `accepted-${index}`,
          status: "accepted",
        })),
      };
    },
  };
}

describe("PostHog aggregate export ingestion", () => {
  it("uses the authenticated catalog and makes no write in default dry-run mode", async () => {
    const cwd = await temporaryDirectory();
    const ingest = vi.fn();
    const client = exportClient({ objectTypes: ["events"], onIngest: ingest });
    const logs: string[] = [];

    const result = await ingestPostHogExport({
      apply: false,
      cwd,
      client,
      log: (line) => logs.push(line),
    });

    expect(result).toMatchObject({
      mode: "dry-run",
      decision: "export",
      expected: 5,
      submitted: 0,
    });
    expect(ingest).not.toHaveBeenCalled();
    expect(logs.join("\n")).toContain("No HydraDB write was made");
    expect(logs.join("\n")).not.toContain("Feature flag audit:");
  });

  it("refuses export when the catalog advertises native annotation coverage", async () => {
    const ingest = vi.fn();
    const result = await ingestPostHogExport({
      apply: true,
      client: exportClient({
        objectTypes: [{ object_type: "annotations" }],
        onIngest: ingest,
      }),
      log: () => undefined,
    });

    expect(result).toMatchObject({
      mode: "native-supported",
      decision: "native",
      submitted: 0,
    });
    expect(ingest).not.toHaveBeenCalled();
  });

  it.each(["events", "insight", "feature_flags", "dashboard"])(
    "permits export fallback when the catalog only advertises %s coverage",
    async (objectType) => {
      const cwd = await temporaryDirectory();
      const ingest = vi.fn();
      const result = await ingestPostHogExport({
        apply: false,
        cwd,
        client: exportClient({
          objectTypes: [{ object_type: objectType }],
          onIngest: ingest,
        }),
        log: () => undefined,
      });

      expect(result).toMatchObject({
        mode: "dry-run",
        decision: "export",
        expected: 5,
        submitted: 0,
      });
      expect(ingest).not.toHaveBeenCalled();
    },
  );

  it("upserts exactly five marked aggregate records and retains sanitized seed-state citations", async () => {
    const cwd = await temporaryDirectory();
    await mkdir(join(cwd, "seed"), { recursive: true });
    await writeFile(
      join(cwd, "seed/state.local.json"),
      JSON.stringify({
        version: 1,
        seedId: SEED_ID,
        updatedAt: "2026-08-01T17:00:00.000Z",
        entries: Object.fromEntries(
          FIXTURE_RECORDS.filter((item) => item.source === "posthog").map((record, index) => [
            record.id,
            {
              fixtureId: record.id,
              provider: "posthog",
              providerId: `annotation-${index + 91}`,
              url:
                index === 0
                  ? "https://us.posthog.com/project/42/annotations?api_key=must-not-index#secret"
                  : `https://us.posthog.com/project/42/annotations/${index + 91}`,
              occurredAt: record.occurredAt,
              updatedAt: "2026-08-01T17:00:00.000Z",
            },
          ]),
        ),
      }),
    );

    let captured: HydraAppKnowledgeItem[] = [];
    let capturedOptions: HydraIngestOptions | undefined;
    const logs: string[] = [];
    const result = await ingestPostHogExport({
      apply: true,
      cwd,
      client: exportClient({
        objectTypes: ["events"],
        onIngest(items, options) {
          captured = Array.isArray(items) ? items : [items];
          capturedOptions = options;
        },
      }),
      log: (line) => logs.push(line),
    });

    expect(result).toMatchObject({
      mode: "apply",
      decision: "export",
      expected: 5,
      submitted: 5,
      accepted: 5,
      failed: 0,
      providerReferencesRetained: 5,
    });
    expect(capturedOptions).toEqual({ upsert: true });
    expect(captured).toHaveLength(5);
    expect(new Set(captured.map((item) => item.id)).size).toBe(5);
    expect(captured.every((item) => item.type === "posthog_export")).toBe(true);
    expect(
      captured.every(
        (item) =>
          item.additional_metadata?.seed_id === SEED_ID &&
          item.additional_metadata?.fixture_id === item.id &&
          item.additional_metadata?.ingestion_path === POSTHOG_EXPORT_INGESTION_PATH &&
          item.content.text?.includes(`fixture_id=${item.id}`) &&
          item.content.text?.includes(`ingestion_path=${POSTHOG_EXPORT_INGESTION_PATH}`),
      ),
    ).toBe(true);

    const retained = captured.find((item) => item.id === "posthog-flag-rollout-0910");
    expect(retained).toMatchObject({
      url: "https://us.posthog.com/project/42/annotations",
      additional_metadata: {
        provider_object_id: "annotation-91",
        provider_url: "https://us.posthog.com/project/42/annotations",
        citation_origin: "provider_seed_state",
      },
    });
    expect(JSON.stringify(captured)).not.toContain("must-not-index");

    const logOutput = logs.join("\n");
    for (const record of FIXTURE_RECORDS.filter((item) => item.source === "posthog")) {
      expect(logOutput).not.toContain(record.content);
    }
  });

  it("refuses apply without all five owned PostHog seed-state references", async () => {
    const cwd = await temporaryDirectory();
    await expect(
      ingestPostHogExport({
        apply: true,
        cwd,
        client: exportClient({ objectTypes: ["events"] }),
        log: () => undefined,
      }),
    ).rejects.toThrow("requires all 5 owned annotation IDs and URLs");
  });

  it("rejects an empty or partial HydraDB ingestion result", async () => {
    const cwd = await temporaryDirectory();
    await mkdir(join(cwd, "seed"), { recursive: true });
    const records = FIXTURE_RECORDS.filter((item) => item.source === "posthog");
    await writeFile(
      join(cwd, "seed/state.local.json"),
      JSON.stringify({
        version: 1,
        seedId: SEED_ID,
        updatedAt: "2026-08-01T17:00:00.000Z",
        entries: Object.fromEntries(
          records.map((record, index) => [
            record.id,
            {
              fixtureId: record.id,
              provider: "posthog",
              providerId: `annotation-${index}`,
              url: `https://us.posthog.com/project/42/annotations/${index}`,
              occurredAt: record.occurredAt,
              updatedAt: "2026-08-01T17:00:00.000Z",
            },
          ]),
        ),
      }),
    );

    await expect(
      ingestPostHogExport({
        apply: true,
        cwd,
        client: exportClient({ objectTypes: ["events"], resultsCount: 4 }),
        log: () => undefined,
      }),
    ).rejects.toThrow("4/5 PostHog export results");
  });
});
