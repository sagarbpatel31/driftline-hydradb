import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { FIXTURE_RECORDS } from "../src/lib/fixtures";
import type { HydraDBClient, HydraFileInput } from "../src/lib/hydradb";
import { ingestDocuments } from "../scripts/ingest-documents";
import {
  loadLocalEnvironment,
  parseEnvironmentFile,
  redactSecrets,
} from "../scripts/env";
import { githubAdapter } from "../scripts/seed/adapters/github";
import { linearAdapter } from "../scripts/seed/adapters/linear";
import { posthogAdapter } from "../scripts/seed/adapters/posthog";
import { slackAdapter } from "../scripts/seed/adapters/slack";
import { requestJson, type FetchLike } from "../scripts/seed/http";
import { commentMarker, fixtureBody } from "../scripts/seed/markers";
import { seedProviders } from "../scripts/seed/runner";
import type { ProviderAdapter, SeedContext, SeedLogger } from "../scripts/seed/types";

const temporaryDirectories: string[] = [];
const silentLogger: SeedLogger = { info() {}, warn() {}, error() {} };

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "driftline-seed-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function json(body: unknown, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...(headers ?? {}) },
  });
}

function recordsFor(source: "slack" | "github" | "linear" | "posthog") {
  return FIXTURE_RECORDS.filter((record) => record.source === source);
}

describe("local environment loading", () => {
  it("parses dotenv syntax without a dependency", () => {
    expect(
      parseEnvironmentFile(`\n# ignored\nexport A=one\nB="two\\nlines"\nC='literal # value'\nD=value # note\ninvalid line\n`),
    ).toEqual({ A: "one", B: "two\nlines", C: "literal # value", D: "value" });
  });

  it("loads seed values after app values while preserving explicit process values", async () => {
    const cwd = await temporaryDirectory();
    await writeFile(join(cwd, ".env.local"), "A=app\nB=app\n");
    await writeFile(join(cwd, ".env.seed.local"), "B=seed\nC=seed\n");
    const target = { A: "process" };
    const result = await loadLocalEnvironment({ cwd, target });
    expect(target).toEqual({ A: "process", B: "seed", C: "seed" });
    expect(result.loadedFiles).toHaveLength(2);
  });

  it("redacts configured values and authorization forms", () => {
    const secret = "ghp_never-log-this";
    const output = redactSecrets(`token=${secret} Authorization: Bearer ${secret}`, {
      GITHUB_TOKEN: secret,
    });
    expect(output).not.toContain(secret);
    expect(output).toContain("[REDACTED]");
  });
});

describe("provider seed safety", () => {
  it("performs zero fetches and writes no state in default dry-run mode", async () => {
    const cwd = await temporaryDirectory();
    const fetchImpl = vi.fn(() => {
      throw new Error("fetch must not be called");
    }) as unknown as FetchLike;
    const result = await seedProviders({
      apply: false,
      cwd,
      env: {},
      fetchImpl,
      logger: silentLogger,
    });
    expect(result.mode).toBe("dry-run");
    expect(result.totalExpected).toBe(20);
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(readFile(join(cwd, "seed/state.local.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("paginates Slack, creates seven marked messages once, and reuses them on rerun", async () => {
    const messages: Array<{ ts: string; text: string }> = [];
    let initialPage = true;
    const fetchImpl: FetchLike = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.includes("conversations.history")) {
        const cursor = new URL(url).searchParams.get("cursor");
        if (initialPage && !cursor) return json({ ok: true, messages: [], response_metadata: { next_cursor: "page-2" } });
        initialPage = false;
        return json({ ok: true, messages, response_metadata: { next_cursor: "" } });
      }
      if (url.endsWith("chat.postMessage")) {
        const body = JSON.parse(String(init?.body)) as { text: string };
        const message = { ts: `${messages.length + 1}.000001`, text: body.text };
        messages.push(message);
        return json({ ok: true, ts: message.ts, message });
      }
      if (url.includes("chat.getPermalink")) {
        const timestamp = new URL(url).searchParams.get("message_ts");
        return json({ ok: true, permalink: `https://workspace.slack.com/archives/C123/p${timestamp}` });
      }
      throw new Error(`Unexpected Slack URL: ${url}`);
    }) as FetchLike;
    const context: SeedContext = {
      apply: true,
      env: { SLACK_BOT_TOKEN: "xoxb-secret", SLACK_CHANNEL_ID: "C123" },
      fetchImpl,
      logger: silentLogger,
      sleep: async () => undefined,
    };
    const first = await slackAdapter.apply(recordsFor("slack"), context);
    const second = await slackAdapter.apply(recordsFor("slack"), context);
    expect(first.created).toBe(7);
    expect(second).toMatchObject({ created: 0, reused: 7 });
    expect(messages.every((message) => message.text.includes("seed_id=driftline-inc-482-v1"))).toBe(true);
  });

  it("aborts when multiple Slack objects claim the same fixture", async () => {
    const record = recordsFor("slack")[0];
    const fetchImpl: FetchLike = async () => json({
      ok: true,
      messages: [
        { ts: "1.0", text: fixtureBody(record) },
        { ts: "2.0", text: fixtureBody(record) },
      ],
      response_metadata: { next_cursor: "" },
    });
    await expect(slackAdapter.apply([record], {
      apply: true,
      env: { SLACK_BOT_TOKEN: "secret", SLACK_CHANNEL_ID: "C123" },
      fetchImpl,
      logger: silentLogger,
    })).rejects.toThrow("multiple objects claim");
  });

  it("aborts instead of trusting a partial Slack history at the page cap", async () => {
    const record = recordsFor("slack")[0];
    let pages = 0;
    const fetchImpl: FetchLike = async () => {
      pages += 1;
      return json({
        ok: true,
        messages: [],
        response_metadata: { next_cursor: `page-${pages + 1}` },
      });
    };
    await expect(slackAdapter.apply([record], {
      apply: true,
      env: { SLACK_BOT_TOKEN: "secret", SLACK_CHANNEL_ID: "C123" },
      fetchImpl,
      logger: silentLogger,
    })).rejects.toThrow("pagination exceeded the 100-page safety limit");
    expect(pages).toBe(100);
  });

  it("reconciles existing GitHub PRs and review evidence without writes", async () => {
    const records = recordsFor("github");
    const [pr1842, review1842, pr1851, review1851] = records;
    const methods: string[] = [];
    const fetchImpl: FetchLike = vi.fn(async (input, init) => {
      methods.push((init?.method ?? "GET").toUpperCase());
      const url = String(input);
      if (/\/repos\/acme\/checkout$/.test(url)) return json({ default_branch: "main" });
      if (url.includes("/pulls?")) return json([
        { id: 1842, number: 1, title: pr1842.title, body: fixtureBody(pr1842), html_url: "https://github.test/p/1", head: { ref: "driftline/fixture-pr-1842" } },
        { id: 1851, number: 2, title: pr1851.title, body: fixtureBody(pr1851), html_url: "https://github.test/p/2", head: { ref: "driftline/fixture-pr-1851" } },
      ]);
      if (url.includes("/pulls/1/reviews")) return json([{ id: 11, body: fixtureBody(review1842), html_url: "https://github.test/r/11" }]);
      if (url.includes("/pulls/2/reviews")) return json([{ id: 12, body: fixtureBody(review1851), html_url: "https://github.test/r/12" }]);
      throw new Error(`Unexpected GitHub URL: ${url}`);
    }) as FetchLike;
    const result = await githubAdapter.apply(records, {
      apply: true,
      env: { GITHUB_TOKEN: "secret", GITHUB_REPOSITORY: "acme/checkout" },
      fetchImpl,
      logger: silentLogger,
    });
    expect(result).toMatchObject({ expected: 4, created: 0, reused: 4 });
    expect(methods.every((method) => method === "GET")).toBe(true);
  });

  it("reconciles four existing Linear issues and their marked comments", async () => {
    const records = recordsFor("linear");
    const fetchImpl: FetchLike = vi.fn(async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as { query: string; variables: { issueId?: string } };
      if (request.query.includes("DriftlineIssues")) {
        return json({ data: { issues: { nodes: records.map((record, index) => ({
          id: `issue-${index}`,
          identifier: `LIN-${index}`,
          title: record.title,
          description: fixtureBody(record),
          url: `https://linear.test/issue-${index}`,
        })), pageInfo: { hasNextPage: false } } } });
      }
      if (request.query.includes("DriftlineComments")) {
        const index = Number(request.variables.issueId?.split("-")[1]);
        return json({ data: { issue: { comments: { nodes: [{
          id: `comment-${index}`,
          body: commentMarker(records[index]),
        }], pageInfo: { hasNextPage: false } } } } });
      }
      throw new Error("Linear mutation was not expected for an idempotent rerun.");
    }) as FetchLike;
    const result = await linearAdapter.apply(records, {
      apply: true,
      env: { LINEAR_API_KEY: "secret", LINEAR_TEAM_ID: "team", LINEAR_PROJECT_ID: "project" },
      fetchImpl,
      logger: silentLogger,
    });
    expect(result).toMatchObject({ expected: 4, created: 0, reused: 4 });
  });

  it("reconciles exactly five aggregate PostHog annotations without writes", async () => {
    const records = recordsFor("posthog");
    const fetchImpl: FetchLike = vi.fn(async (_input, init) => {
      expect((init?.method ?? "GET").toUpperCase()).toBe("GET");
      return json({ results: records.map((record, index) => ({
        id: index + 1,
        content: fixtureBody(record),
        date_marker: record.occurredAt,
      })), next: null });
    }) as FetchLike;
    const result = await posthogAdapter.apply(records, {
      apply: true,
      env: {
        POSTHOG_HOST: "https://us.posthog.com",
        POSTHOG_PROJECT_ID: "42",
        POSTHOG_PERSONAL_API_KEY: "secret",
      },
      fetchImpl,
      logger: silentLogger,
    });
    expect(result).toMatchObject({ expected: 5, created: 0, reused: 5 });
  });

  it("redacts even an adapter-supplied secret before logging and state persistence", async () => {
    const cwd = await temporaryDirectory();
    const token = "xoxb-never-persist-or-log";
    const lines: string[] = [];
    const logger: SeedLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) };
    const adapter: ProviderAdapter = {
      provider: "slack",
      requiredEnvironment: ["SLACK_BOT_TOKEN", "SLACK_CHANNEL_ID"],
      async apply(records, context) {
        context.logger.info(`credential=${context.env.SLACK_BOT_TOKEN}`);
        return {
          provider: "slack",
          expected: records.length,
          created: records.length,
          reused: 0,
          entries: records.map((record, index) => ({
            fixtureId: record.id,
            provider: "slack",
            providerId: `safe-${index}`,
            occurredAt: record.occurredAt,
            updatedAt: new Date().toISOString(),
          })),
        };
      },
    };
    await seedProviders({
      apply: true,
      cwd,
      env: { SLACK_BOT_TOKEN: token, SLACK_CHANNEL_ID: "C123" },
      fetchImpl: vi.fn() as unknown as FetchLike,
      logger,
      adapters: [adapter],
    });
    const state = await readFile(join(cwd, "seed/state.local.json"), "utf8");
    expect(lines.join("\n")).not.toContain(token);
    expect(state).not.toContain(token);
    expect(state).toContain("slack-checkout-alert-0918");
  });

  it("retries a rate-limited request once without exposing response bodies", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json({ message: "secret response" }, 429, { "retry-after": "0" }))
      .mockResolvedValueOnce(json({ ok: true }));
    const sleep = vi.fn(async () => undefined);
    const result = await requestJson<{ ok: boolean }>(fetchImpl, "https://provider.test/items", { method: "GET" }, {
      provider: "Provider",
      sleep,
    });
    expect(result.data.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });
});

describe("document-only ingestion", () => {
  it("is a no-call dry-run and uploads only four marked Markdown files with --apply", async () => {
    const ingestFile = vi.fn(async (_input: HydraFileInput) => ({
      results: [{ id: "document", status: "queued" }],
    }));
    const client = { ingestFile } as unknown as Pick<HydraDBClient, "ingestFile">;
    await ingestDocuments({ apply: false, client, log() {} });
    expect(ingestFile).not.toHaveBeenCalled();
    const result = await ingestDocuments({ apply: true, client, log() {} });
    expect(result).toMatchObject({ mode: "apply", accepted: 4, failed: 0 });
    expect(ingestFile).toHaveBeenCalledTimes(4);
    for (const [input] of ingestFile.mock.calls) {
      expect(input.additionalMetadata).toBeDefined();
      const metadata = input.additionalMetadata!;
      expect(metadata).toMatchObject({
        seed_id: "driftline-inc-482-v1",
        source: "document",
        ingestion_path: "document_upload_v1",
      });
      expect(metadata.fixture_id).toMatch(/^document-/);
    }
  });
});
