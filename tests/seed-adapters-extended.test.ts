import { describe, expect, it, vi } from "vitest";

import { FIXTURE_RECORDS } from "../src/lib/fixtures";
import { githubAdapter } from "../scripts/seed/adapters/github";
import { linearAdapter } from "../scripts/seed/adapters/linear";
import { posthogAdapter } from "../scripts/seed/adapters/posthog";
import type { FetchLike } from "../scripts/seed/http";
import { commentMarker, fixtureBody } from "../scripts/seed/markers";
import type { SeedContext } from "../scripts/seed/types";

function json(body: unknown, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...(headers ?? {}) },
  });
}

const logger = { info() {}, warn() {}, error() {} };

function recordsFor(source: "github" | "linear" | "posthog") {
  return FIXTURE_RECORDS.filter((record) => record.source === source);
}

describe("extended GitHub seed reconciliation", () => {
  it("paginates, retries 429, creates once, and reuses every PR/review", async () => {
    const records = recordsFor("github");
    const pulls: Array<Record<string, unknown>> = [];
    const reviews = new Map<number, Array<Record<string, unknown>>>();
    let rateLimited = false;
    let listRuns = 0;
    let writes = 0;
    const delays: number[] = [];

    const fetchImpl: FetchLike = vi.fn(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/repos/acme/checkout")) {
        if (!rateLimited) {
          rateLimited = true;
          return json({ message: "do not log this body" }, 429, { "retry-after": "0" });
        }
        return json({ default_branch: "main" });
      }
      if (url.includes("/pulls?")) {
        const page = Number(new URL(url).searchParams.get("page"));
        if (page === 1) {
          listRuns += 1;
          if (listRuns === 1) {
            return json(
              Array.from({ length: 100 }, (_, index) => ({
                id: 10_000 + index,
                number: 10_000 + index,
                title: `unrelated-${index}`,
                body: "unrelated",
                html_url: `https://github.test/p/${10_000 + index}`,
                head: { ref: `unrelated-${index}` },
              })),
            );
          }
          return json(pulls);
        }
        return json(pulls);
      }
      if (url.includes("/git/ref/heads/driftline%2Ffixture-pr-")) return json({}, 404);
      if (url.endsWith("/git/ref/heads/main")) return json({ object: { sha: "base-sha" } });
      if (url.endsWith("/git/refs") && method === "POST") {
        writes += 1;
        return json({ object: { sha: "base-sha" } }, 201);
      }
      if (url.includes("/contents/") && method === "GET") return json({}, 404);
      if (url.includes("/contents/") && method === "PUT") {
        writes += 1;
        return json({ html_url: "https://github.test/content" }, 201);
      }
      if (url.endsWith("/pulls") && method === "POST") {
        writes += 1;
        const body = JSON.parse(String(init?.body)) as {
          title: string;
          body: string;
          head: string;
        };
        const number = pulls.length + 1;
        const pull = {
          id: 1_800 + number,
          number,
          title: body.title,
          body: body.body,
          html_url: `https://github.test/p/${number}`,
          head: { ref: body.head },
        };
        pulls.push(pull);
        return json(pull, 201);
      }
      const reviewMatch = url.match(/\/pulls\/(\d+)\/reviews/);
      if (reviewMatch && method === "GET") {
        return json(reviews.get(Number(reviewMatch[1])) ?? []);
      }
      if (reviewMatch && method === "POST") {
        writes += 1;
        const pullNumber = Number(reviewMatch[1]);
        const body = JSON.parse(String(init?.body)) as { body: string; event: string };
        expect(body.event).toBe("COMMENT");
        const review = {
          id: 9_000 + pullNumber,
          body: body.body,
          html_url: `https://github.test/r/${pullNumber}`,
        };
        reviews.set(pullNumber, [review]);
        return json(review, 200);
      }
      throw new Error(`Unexpected GitHub request: ${method} ${url}`);
    });

    const context: SeedContext = {
      apply: true,
      env: { GITHUB_TOKEN: "github-secret", GITHUB_REPOSITORY: "acme/checkout" },
      fetchImpl,
      logger,
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
    };
    const first = await githubAdapter.apply(records, context);
    const writesAfterFirst = writes;
    const second = await githubAdapter.apply(records, context);

    expect(first).toMatchObject({ expected: 4, created: 4, reused: 0 });
    expect(second).toMatchObject({ expected: 4, created: 0, reused: 4 });
    expect(writesAfterFirst).toBe(8);
    expect(writes).toBe(writesAfterFirst);
    expect(listRuns).toBe(2);
    expect(delays.filter((delay) => delay >= 1_000)).toHaveLength(8);
    expect(String(fetchImpl)).not.toContain("github-secret");
  });

  it("aborts an unowned deterministic branch without exposing its token", async () => {
    const record = recordsFor("github")[0];
    const token = "github-do-not-leak";
    const fetchImpl: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith("/repos/acme/checkout")) return json({ default_branch: "main" });
      return json([
        {
          id: 1,
          number: 1,
          title: "unowned",
          body: "no fixture marker",
          html_url: "https://github.test/p/1",
          head: { ref: "driftline/fixture-pr-1842" },
        },
      ]);
    };
    const promise = githubAdapter.apply(recordsFor("github"), {
      apply: true,
      env: { GITHUB_TOKEN: token, GITHUB_REPOSITORY: "acme/checkout" },
      fetchImpl,
      logger,
    });
    await expect(promise).rejects.toThrow("belongs to another PR");
    await promise.catch((error: unknown) =>
      expect(String(error)).not.toContain(token),
    );
    expect(record.id).toBe("github-pr-1842");
  });

  it.each([
    ["Retry-After", { "retry-after": "0" }],
    ["exhausted primary limit", {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "0",
    }],
  ])("retries one GitHub 403 with the official %s signal", async (_label, headers) => {
    const record = recordsFor("github")[0];
    let repositoryCalls = 0;
    const delays: number[] = [];
    const fetchImpl: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith("/repos/acme/checkout")) {
        repositoryCalls += 1;
        return repositoryCalls === 1
          ? json({ message: "private rate-limit body" }, 403, headers)
          : json({ default_branch: "main" });
      }
      return json([{
        id: 1,
        number: 1,
        title: "unowned",
        body: "no fixture marker",
        html_url: "https://github.test/p/1",
        head: { ref: "driftline/fixture-pr-1842" },
      }]);
    };

    await expect(
      githubAdapter.apply(recordsFor("github"), {
        apply: true,
        env: { GITHUB_TOKEN: "secret", GITHUB_REPOSITORY: "acme/checkout" },
        fetchImpl,
        logger,
        sleep: async (milliseconds) => {
          delays.push(milliseconds);
        },
      }),
    ).rejects.toThrow("belongs to another PR");
    expect(record.id).toBe("github-pr-1842");
    expect(repositoryCalls).toBe(2);
    expect(delays).toHaveLength(1);
  });

  it("does not retry an ordinary GitHub 403 and bounds a signaled 403 to one retry", async () => {
    const noSignalFetch = vi.fn(async () => json({ message: "forbidden" }, 403)) as unknown as FetchLike;
    const noSignalSleep = vi.fn(async () => undefined);
    await expect(
      githubAdapter.apply(recordsFor("github"), {
        apply: true,
        env: { GITHUB_TOKEN: "secret", GITHUB_REPOSITORY: "acme/checkout" },
        fetchImpl: noSignalFetch,
        logger,
        sleep: noSignalSleep,
      }),
    ).rejects.toThrow("GitHub request failed (403)");
    expect(noSignalFetch).toHaveBeenCalledOnce();
    expect(noSignalSleep).not.toHaveBeenCalled();

    const signaledFetch = vi.fn(async () =>
      json({ message: "private body" }, 403, { "retry-after": "0" }),
    ) as unknown as FetchLike;
    const signaledSleep = vi.fn(async () => undefined);
    await expect(
      githubAdapter.apply(recordsFor("github"), {
        apply: true,
        env: { GITHUB_TOKEN: "secret", GITHUB_REPOSITORY: "acme/checkout" },
        fetchImpl: signaledFetch,
        logger,
        sleep: signaledSleep,
      }),
    ).rejects.toThrow("GitHub request failed (403)");
    expect(signaledFetch).toHaveBeenCalledTimes(2);
    expect(signaledSleep).toHaveBeenCalledOnce();
  });

  it("aborts instead of trusting a partial pull inventory at the page cap", async () => {
    let pullPages = 0;
    const fullPage = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      number: index + 1,
      title: `unrelated-${index}`,
      body: "unrelated",
      html_url: `https://github.test/p/${index + 1}`,
      head: { ref: `unrelated-${index}` },
    }));
    const fetchImpl: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith("/repos/acme/checkout")) return json({ default_branch: "main" });
      if (url.includes("/pulls?")) {
        pullPages += 1;
        return json(fullPage);
      }
      throw new Error(`Unexpected GitHub request: ${url}`);
    };

    await expect(
      githubAdapter.apply(recordsFor("github"), {
        apply: true,
        env: { GITHUB_TOKEN: "secret", GITHUB_REPOSITORY: "acme/checkout" },
        fetchImpl,
        logger,
      }),
    ).rejects.toThrow("pull pagination exceeded the 100-page safety limit");
    expect(pullPages).toBe(100);
  });

  it("aborts instead of trusting a partial review inventory at the page cap", async () => {
    const records = recordsFor("github");
    const [pr1842, , pr1851] = records;
    let reviewPages = 0;
    const fullReviewPage = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      body: "unrelated",
    }));
    const fetchImpl: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith("/repos/acme/checkout")) return json({ default_branch: "main" });
      if (url.includes("/pulls?")) {
        return json([
          {
            id: 1842,
            number: 1,
            title: pr1842.title,
            body: fixtureBody(pr1842),
            html_url: "https://github.test/p/1",
            head: { ref: "driftline/fixture-pr-1842" },
          },
          {
            id: 1851,
            number: 2,
            title: pr1851.title,
            body: fixtureBody(pr1851),
            html_url: "https://github.test/p/2",
            head: { ref: "driftline/fixture-pr-1851" },
          },
        ]);
      }
      if (url.includes("/pulls/1/reviews?")) {
        reviewPages += 1;
        return json(fullReviewPage);
      }
      throw new Error(`Unexpected GitHub request: ${url}`);
    };

    await expect(
      githubAdapter.apply(records, {
        apply: true,
        env: { GITHUB_TOKEN: "secret", GITHUB_REPOSITORY: "acme/checkout" },
        fetchImpl,
        logger,
      }),
    ).rejects.toThrow("review pagination exceeded the 100-page safety limit");
    expect(reviewPages).toBe(100);
  });
});

describe("extended Linear seed reconciliation", () => {
  it("paginates, retries 429, creates once, and reuses issues/comments", async () => {
    const records = recordsFor("linear");
    const issues: Array<Record<string, unknown>> = [];
    const comments = new Map<string, Array<Record<string, unknown>>>();
    let issueListRuns = 0;
    let rateLimited = false;
    let writes = 0;

    const fetchImpl: FetchLike = vi.fn(async (_input, init) => {
      if (!rateLimited) {
        rateLimited = true;
        return json({ errors: ["private body"] }, 429, { "retry-after": "0" });
      }
      const request = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      if (request.query.includes("DriftlineIssues")) {
        if (!request.variables.after) {
          issueListRuns += 1;
          if (issueListRuns === 1) {
            return json({
              data: {
                issues: {
                  nodes: Array.from({ length: 100 }, (_, index) => ({
                    id: `unrelated-${index}`,
                    identifier: `OLD-${index}`,
                    title: `Unrelated ${index}`,
                    description: "unrelated",
                    url: `https://linear.test/old-${index}`,
                  })),
                  pageInfo: { hasNextPage: true, endCursor: "page-2" },
                },
              },
            });
          }
          return json({
            data: { issues: { nodes: issues, pageInfo: { hasNextPage: false } } },
          });
        }
        return json({
          data: { issues: { nodes: issues, pageInfo: { hasNextPage: false } } },
        });
      }
      if (request.query.includes("DriftlineComments")) {
        const issueId = String(request.variables.issueId);
        return json({
          data: {
            issue: {
              comments: {
                nodes: comments.get(issueId) ?? [],
                pageInfo: { hasNextPage: false },
              },
            },
          },
        });
      }
      if (request.query.includes("DriftlineIssueCreate")) {
        writes += 1;
        const input = request.variables.input as {
          title: string;
          description: string;
        };
        const issue = {
          id: `issue-${issues.length + 1}`,
          identifier: `DRIFT-${issues.length + 1}`,
          title: input.title,
          description: input.description,
          url: `https://linear.test/issue-${issues.length + 1}`,
        };
        issues.push(issue);
        return json({ data: { issueCreate: { success: true, issue } } });
      }
      if (request.query.includes("DriftlineCommentCreate")) {
        writes += 1;
        const input = request.variables.input as { issueId: string; body: string };
        const comment = { id: `comment-${input.issueId}`, body: input.body };
        comments.set(input.issueId, [comment]);
        return json({ data: { commentCreate: { success: true, comment } } });
      }
      throw new Error("Unexpected Linear operation");
    });

    const context: SeedContext = {
      apply: true,
      env: {
        LINEAR_API_KEY: "linear-secret",
        LINEAR_TEAM_ID: "team",
        LINEAR_PROJECT_ID: "project",
      },
      fetchImpl,
      logger,
    };
    const first = await linearAdapter.apply(records, context);
    const writesAfterFirst = writes;
    const second = await linearAdapter.apply(records, context);

    expect(first).toMatchObject({ expected: 4, created: 4, reused: 0 });
    expect(second).toMatchObject({ expected: 4, created: 0, reused: 4 });
    expect(writesAfterFirst).toBe(8);
    expect(writes).toBe(writesAfterFirst);
    expect(issueListRuns).toBe(2);
  });

  it("aborts duplicate fixture ownership without leaking the API key", async () => {
    const record = recordsFor("linear")[0];
    const token = "linear-do-not-leak";
    const fetchImpl: FetchLike = async () =>
      json({
        data: {
          issues: {
            nodes: [1, 2].map((index) => ({
              id: `issue-${index}`,
              identifier: `D-${index}`,
              title: record.title,
              description: fixtureBody(record),
              url: `https://linear.test/${index}`,
            })),
            pageInfo: { hasNextPage: false },
          },
        },
      });
    const promise = linearAdapter.apply([record], {
      apply: true,
      env: { LINEAR_API_KEY: token, LINEAR_TEAM_ID: "team", LINEAR_PROJECT_ID: "project" },
      fetchImpl,
      logger,
    });
    await expect(promise).rejects.toThrow("multiple issues claim");
    await promise.catch((error: unknown) => expect(String(error)).not.toContain(token));
  });

  it("retries Linear's HTTP-400 RATELIMITED envelope and respects retryAfter", async () => {
    const secret = "linear-secret-not-for-logs";
    const lines: string[] = [];
    const sleep = vi.fn(async () => undefined);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json({
        errors: [{
          message: `private ${secret}`,
          extensions: { code: "RATELIMITED", retryAfter: 2 },
        }],
      }, 400))
      .mockResolvedValueOnce(json({
        data: {
          issues: { nodes: [], pageInfo: { hasNextPage: false } },
        },
      })) as unknown as FetchLike;

    const result = await linearAdapter.apply([], {
      apply: true,
      env: {
        LINEAR_API_KEY: secret,
        LINEAR_TEAM_ID: "team",
        LINEAR_PROJECT_ID: "project",
      },
      fetchImpl,
      logger: {
        info: (line) => lines.push(line),
        warn: (line) => lines.push(line),
        error: (line) => lines.push(line),
      },
      sleep,
    });

    expect(result).toMatchObject({ expected: 0, created: 0, reused: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(2_000);
    expect(lines.join("\n")).not.toContain(secret);
  });

  it("bounds repeated Linear RATELIMITED responses to one retry without leaking details", async () => {
    const secret = "linear-do-not-leak";
    const fetchImpl = vi.fn(async () => json({
      errors: [{
        message: `private ${secret}`,
        extensions: { code: "RATELIMITED", retryAfter: 0 },
      }],
    }, 400)) as unknown as FetchLike;
    const sleep = vi.fn(async () => undefined);
    const promise = linearAdapter.apply([], {
      apply: true,
      env: {
        LINEAR_API_KEY: secret,
        LINEAR_TEAM_ID: "team",
        LINEAR_PROJECT_ID: "project",
      },
      fetchImpl,
      logger,
      sleep,
    });

    await expect(promise).rejects.toThrow("Linear request failed (400)");
    await promise.catch((error: unknown) => {
      expect(String(error)).not.toContain(secret);
      expect(String(error)).not.toContain("private");
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledOnce();
  });

  it("does not retry an ordinary Linear GraphQL HTTP 400", async () => {
    const fetchImpl = vi.fn(async () => json({
      errors: [{ extensions: { code: "BAD_USER_INPUT" } }],
    }, 400)) as unknown as FetchLike;
    const sleep = vi.fn(async () => undefined);
    await expect(
      linearAdapter.apply([], {
        apply: true,
        env: {
          LINEAR_API_KEY: "secret",
          LINEAR_TEAM_ID: "team",
          LINEAR_PROJECT_ID: "project",
        },
        fetchImpl,
        logger,
        sleep,
      }),
    ).rejects.toThrow("Linear request failed (400)");
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("reports a sanitized Linear GraphQL error code without leaking the API key", async () => {
    const secret = "linear-secret-not-for-errors";
    const fetchImpl = vi.fn(async () => json({
      errors: [{
        message: `Permission denied for ${secret}`,
        extensions: { code: "FORBIDDEN" },
      }],
    })) as unknown as FetchLike;
    const promise = linearAdapter.apply([], {
      apply: true,
      env: {
        LINEAR_API_KEY: secret,
        LINEAR_TEAM_ID: "team",
        LINEAR_PROJECT_ID: "project",
      },
      fetchImpl,
      logger,
    });

    await expect(promise).rejects.toThrow("FORBIDDEN");
    await promise.catch((error: unknown) => {
      expect(String(error)).toContain("[REDACTED]");
      expect(String(error)).not.toContain(secret);
    });
  });

  it("rejects a comment ID that lacks the full seed ownership marker", async () => {
    const record = recordsFor("linear")[0];
    const fetchImpl: FetchLike = async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as {
        query: string;
      };
      if (request.query.includes("DriftlineIssues")) {
        return json({
          data: {
            issues: {
              nodes: [{
                id: "issue-1",
                identifier: "D-1",
                title: record.title,
                description: fixtureBody(record),
                url: "https://linear.test/issue-1",
              }],
              pageInfo: { hasNextPage: false },
            },
          },
        });
      }
      return json({
        data: {
          issue: {
            comments: {
              nodes: [{
                id: "comment-1",
                body: `fixture_comment_id=${record.id}-comment`,
              }],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      });
    };

    await expect(
      linearAdapter.apply([record], {
        apply: true,
        env: { LINEAR_API_KEY: "secret", LINEAR_TEAM_ID: "team", LINEAR_PROJECT_ID: "project" },
        fetchImpl,
        logger,
      }),
    ).rejects.toThrow("incomplete ownership marker");
  });

  it("aborts instead of trusting a partial issue inventory at the page cap", async () => {
    let pages = 0;
    const fetchImpl: FetchLike = async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as { query: string };
      if (!request.query.includes("DriftlineIssues")) {
        throw new Error("Unexpected Linear operation");
      }
      pages += 1;
      return json({
        data: {
          issues: {
            nodes: [],
            pageInfo: { hasNextPage: true, endCursor: `page-${pages}` },
          },
        },
      });
    };

    await expect(
      linearAdapter.apply(recordsFor("linear"), {
        apply: true,
        env: { LINEAR_API_KEY: "secret", LINEAR_TEAM_ID: "team", LINEAR_PROJECT_ID: "project" },
        fetchImpl,
        logger,
      }),
    ).rejects.toThrow("issue pagination exceeded the 100-page safety limit");
    expect(pages).toBe(100);
  });

  it("aborts instead of trusting a partial comment inventory at the page cap", async () => {
    const record = recordsFor("linear")[0];
    let commentPages = 0;
    const fetchImpl: FetchLike = async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as { query: string };
      if (request.query.includes("DriftlineIssues")) {
        return json({
          data: {
            issues: {
              nodes: [{
                id: "issue-1",
                identifier: "D-1",
                title: record.title,
                description: fixtureBody(record),
                url: "https://linear.test/issue-1",
              }],
              pageInfo: { hasNextPage: false },
            },
          },
        });
      }
      if (request.query.includes("DriftlineComments")) {
        commentPages += 1;
        return json({
          data: {
            issue: {
              comments: {
                nodes: [],
                pageInfo: {
                  hasNextPage: true,
                  endCursor: `comment-page-${commentPages}`,
                },
              },
            },
          },
        });
      }
      throw new Error("Unexpected Linear operation");
    };

    await expect(
      linearAdapter.apply([record], {
        apply: true,
        env: { LINEAR_API_KEY: "secret", LINEAR_TEAM_ID: "team", LINEAR_PROJECT_ID: "project" },
        fetchImpl,
        logger,
      }),
    ).rejects.toThrow("comment pagination exceeded the 100-page safety limit");
    expect(commentPages).toBe(100);
  });
});

describe("extended PostHog seed reconciliation", () => {
  it("paginates, retries 429, creates five annotations once, and reuses them", async () => {
    const records = recordsFor("posthog");
    const annotations: Array<Record<string, unknown>> = [];
    let listRuns = 0;
    let rateLimited = false;
    let writes = 0;
    const base = "https://us.posthog.com";

    const fetchImpl: FetchLike = vi.fn(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET") {
        if (!rateLimited) {
          rateLimited = true;
          return json({ detail: "private body" }, 429, { "retry-after": "0" });
        }
        if (url.includes("cursor=page-2")) {
          return json({ results: annotations, next: null });
        }
        listRuns += 1;
        if (listRuns === 1) {
          return json({
            results: Array.from({ length: 100 }, (_, index) => ({
              id: 10_000 + index,
              content: `unrelated-${index}`,
            })),
            next: `${base}/api/projects/42/annotations/?cursor=page-2`,
          });
        }
        return json({ results: annotations, next: null });
      }
      if (method === "POST") {
        writes += 1;
        const body = JSON.parse(String(init?.body)) as {
          content: string;
          date_marker: string;
        };
        const annotation = {
          id: writes,
          content: body.content,
          date_marker: body.date_marker,
        };
        annotations.push(annotation);
        return json(annotation, 201);
      }
      throw new Error(`Unexpected PostHog request: ${method} ${url}`);
    });

    const context: SeedContext = {
      apply: true,
      env: {
        POSTHOG_HOST: base,
        POSTHOG_PROJECT_ID: "42",
        POSTHOG_PERSONAL_API_KEY: "posthog-secret",
      },
      fetchImpl,
      logger,
    };
    const first = await posthogAdapter.apply(records, context);
    const writesAfterFirst = writes;
    const second = await posthogAdapter.apply(records, context);

    expect(first).toMatchObject({ expected: 5, created: 5, reused: 0 });
    expect(second).toMatchObject({ expected: 5, created: 0, reused: 5 });
    expect(writesAfterFirst).toBe(5);
    expect(writes).toBe(writesAfterFirst);
    expect(listRuns).toBe(2);
  });

  it("aborts duplicate annotation ownership without leaking the personal key", async () => {
    const record = recordsFor("posthog")[0];
    const token = "posthog-do-not-leak";
    const fetchImpl: FetchLike = async () =>
      json({
        results: [1, 2].map((id) => ({ id, content: fixtureBody(record) })),
        next: null,
      });
    const promise = posthogAdapter.apply([record], {
      apply: true,
      env: {
        POSTHOG_HOST: "https://us.posthog.com",
        POSTHOG_PROJECT_ID: "42",
        POSTHOG_PERSONAL_API_KEY: token,
      },
      fetchImpl,
      logger,
    });
    await expect(promise).rejects.toThrow("multiple annotations claim");
    await promise.catch((error: unknown) => expect(String(error)).not.toContain(token));
  });

  it("aborts instead of trusting a partial annotation inventory at the page cap", async () => {
    const base = "https://us.posthog.com";
    let pages = 0;
    const fetchImpl: FetchLike = async () => {
      pages += 1;
      return json({
        results: [],
        next: `${base}/api/projects/42/annotations/?cursor=page-${pages + 1}`,
      });
    };

    await expect(
      posthogAdapter.apply(recordsFor("posthog"), {
        apply: true,
        env: {
          POSTHOG_HOST: base,
          POSTHOG_PROJECT_ID: "42",
          POSTHOG_PERSONAL_API_KEY: "secret",
        },
        fetchImpl,
        logger,
      }),
    ).rejects.toThrow("pagination exceeded the 100-page safety limit");
    expect(pages).toBe(100);
  });

  it.each([
    "http://posthog.example",
    "https://user:password@us.posthog.com",
    "ftp://us.posthog.com",
  ])("rejects unsafe PostHog host %s before fetching", async (host) => {
    const fetchImpl = vi.fn() as unknown as FetchLike;
    await expect(
      posthogAdapter.apply([], {
        apply: true,
        env: {
          POSTHOG_HOST: host,
          POSTHOG_PROJECT_ID: "42",
          POSTHOG_PERSONAL_API_KEY: "secret",
        },
        fetchImpl,
        logger,
      }),
    ).rejects.toThrow(/POSTHOG_HOST/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("allows plain HTTP only for an explicit loopback development endpoint", async () => {
    const fetchImpl: FetchLike = vi.fn(async () =>
      json({ results: [], next: null }),
    ) as FetchLike;
    const result = await posthogAdapter.apply([], {
      apply: true,
      env: {
        NODE_ENV: "development",
        POSTHOG_HOST: "http://127.0.0.1:8000",
        POSTHOG_PROJECT_ID: "42",
        POSTHOG_PERSONAL_API_KEY: "secret",
      },
      fetchImpl,
      logger,
    });
    expect(result).toMatchObject({ expected: 0, created: 0, reused: 0 });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});
