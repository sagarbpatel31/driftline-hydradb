import type { EvidenceRecord } from "../../../src/lib/types";
import { requiredEnvironment } from "../../env";
import { fixtureBody, fixtureTitle, hasFixtureMarker } from "../markers";
import {
  requestJson,
  SeedHttpError,
  type JsonResponse,
  type RetryDirective,
} from "../http";
import type { ProviderAdapter, SeedContext, SeedStateEntry } from "../types";

interface GitHubRepository { default_branch: string }
interface GitHubReference { object: { sha: string } }
interface GitHubContent { content?: string; html_url?: string }
interface GitHubPull {
  id: number;
  number: number;
  body?: string | null;
  title: string;
  html_url: string;
  head: { ref: string };
}
interface GitHubReview { id: number; body?: string | null; html_url?: string }

const PR_GROUPS = [
  { prId: "github-pr-1842", reviewId: "github-review-1842", branch: "driftline/fixture-pr-1842" },
  { prId: "github-pr-1851", reviewId: "github-review-1851", branch: "driftline/fixture-pr-1851" },
] as const;

const MUTATIVE_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);
const GITHUB_MUTATION_DELAY_MS = 1_000;

async function sleep(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function retryAfterMilliseconds(value: string | null): number | undefined {
  if (value === null) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : undefined;
}

function githubRateLimitRetry(response: Response, method: string): RetryDirective | undefined {
  if (response.status !== 403 && response.status !== 429) return undefined;
  const retryAfterHeader = response.headers.get("retry-after");
  const exhausted = response.headers.get("x-ratelimit-remaining")?.trim() === "0";
  if (response.status === 403 && retryAfterHeader === null && !exhausted) {
    return undefined;
  }

  let delayMs = retryAfterMilliseconds(retryAfterHeader);
  if (retryAfterHeader !== null && delayMs === undefined) {
    // The response is rate-limit-signaled, but an invalid delay must not cause
    // an immediate retry.
    return { retry: true, delayMs: Number.POSITIVE_INFINITY };
  }
  if (delayMs === undefined && exhausted) {
    const resetHeader = response.headers.get("x-ratelimit-reset");
    const resetSeconds = resetHeader === null ? Number.NaN : Number(resetHeader);
    delayMs = Number.isFinite(resetSeconds) && resetSeconds >= 0
      ? Math.max(0, resetSeconds * 1_000 - Date.now())
      : GITHUB_MUTATION_DELAY_MS;
  }
  delayMs ??= 50;
  if (MUTATIVE_METHODS.has(method)) {
    delayMs = Math.max(GITHUB_MUTATION_DELAY_MS, delayMs);
  }
  return { retry: true, delayMs };
}

function githubHeaders(token: string): HeadersInit {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };
}

function repositoryParts(repository: string): [string, string] {
  const match = repository.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (!match) throw new Error("GITHUB_REPOSITORY must use the owner/repository form.");
  return [match[1], match[2]];
}

function encodePath(path: string): string {
  return path.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

async function githubJson<T>(
  context: SeedContext,
  token: string,
  path: string,
  init: RequestInit = { method: "GET" },
): Promise<JsonResponse<T>> {
  const method = (init.method ?? "GET").toUpperCase();
  const result = await requestJson<T>(context.fetchImpl, `https://api.github.com${path}`, {
    ...init,
    headers: { ...githubHeaders(token), ...(init.headers ?? {}) },
  }, {
    provider: "GitHub",
    sleep: context.sleep,
    retryResponse: (response) => githubRateLimitRetry(response, method),
  });
  if (MUTATIVE_METHODS.has(method)) {
    await (context.sleep ?? sleep)(GITHUB_MUTATION_DELAY_MS);
  }
  return result;
}

async function githubOptional<T>(
  context: SeedContext,
  token: string,
  path: string,
): Promise<T | undefined> {
  try {
    return (await githubJson<T>(context, token, path)).data;
  } catch (error) {
    if (error instanceof SeedHttpError && error.status === 404) return undefined;
    throw error;
  }
}

async function listPulls(context: SeedContext, token: string, repoPath: string): Promise<GitHubPull[]> {
  const pulls: GitHubPull[] = [];
  for (let page = 1; page <= 100; page += 1) {
    const batch = (await githubJson<GitHubPull[]>(
      context,
      token,
      `${repoPath}/pulls?state=all&per_page=100&page=${page}`,
    )).data;
    pulls.push(...batch);
    if (batch.length < 100) return pulls;
    if (page === 100) {
      throw new Error("GitHub pull pagination exceeded the 100-page safety limit.");
    }
  }
  throw new Error("GitHub pull pagination did not complete.");
}

async function listReviews(
  context: SeedContext,
  token: string,
  repoPath: string,
  pullNumber: number,
): Promise<GitHubReview[]> {
  const reviews: GitHubReview[] = [];
  for (let page = 1; page <= 100; page += 1) {
    const batch = (await githubJson<GitHubReview[]>(
      context,
      token,
      `${repoPath}/pulls/${pullNumber}/reviews?per_page=100&page=${page}`,
    )).data;
    reviews.push(...batch);
    if (batch.length < 100) return reviews;
    if (page === 100) {
      throw new Error("GitHub review pagination exceeded the 100-page safety limit.");
    }
  }
  throw new Error("GitHub review pagination did not complete.");
}

async function ensureOwnedBranch(
  context: SeedContext,
  token: string,
  repoPath: string,
  defaultBranch: string,
  branch: string,
  record: EvidenceRecord,
): Promise<void> {
  const encodedBranch = encodeURIComponent(branch);
  const branchRef = await githubOptional<GitHubReference>(
    context,
    token,
    `${repoPath}/git/ref/heads/${encodedBranch}`,
  );
  let newlyCreated = false;
  if (!branchRef) {
    const base = (await githubJson<GitHubReference>(
      context,
      token,
      `${repoPath}/git/ref/heads/${encodeURIComponent(defaultBranch)}`,
    )).data;
    await githubJson<GitHubReference>(context, token, `${repoPath}/git/refs`, {
      method: "POST",
      body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: base.object.sha }),
    });
    newlyCreated = true;
  }

  const filePath = `driftline-fixtures/${record.id}.md`;
  const existing = await githubOptional<GitHubContent>(
    context,
    token,
    `${repoPath}/contents/${encodePath(filePath)}?ref=${encodeURIComponent(branch)}`,
  );
  if (existing) {
    const decoded = existing.content
      ? Buffer.from(existing.content.replace(/\s/g, ""), "base64").toString("utf8")
      : "";
    if (!hasFixtureMarker(decoded, record.id)) {
      throw new Error(`GitHub conflict: branch ${branch} contains an unowned fixture file.`);
    }
    return;
  }
  if (!newlyCreated) {
    throw new Error(`GitHub conflict: branch ${branch} exists without the expected ownership marker.`);
  }
  await githubJson<GitHubContent>(context, token, `${repoPath}/contents/${encodePath(filePath)}`, {
    method: "PUT",
    body: JSON.stringify({
      message: `Seed ${record.id} synthetic evidence`,
      content: Buffer.from(`${fixtureBody(record)}\n`, "utf8").toString("base64"),
      branch,
    }),
  });
}

export const githubAdapter: ProviderAdapter = {
  provider: "github",
  requiredEnvironment: ["GITHUB_TOKEN", "GITHUB_REPOSITORY"],

  async apply(records: readonly EvidenceRecord[], context: SeedContext) {
    const config = requiredEnvironment(context.env, this.requiredEnvironment, "GitHub seeding");
    const [owner, repository] = repositoryParts(config.GITHUB_REPOSITORY);
    const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}`;
    const repositoryInfo = (await githubJson<GitHubRepository>(context, config.GITHUB_TOKEN, repoPath)).data;
    const pulls = await listPulls(context, config.GITHUB_TOKEN, repoPath);
    const byId = new Map(records.map((record) => [record.id, record]));
    const entries: SeedStateEntry[] = [];
    let created = 0;
    let reused = 0;

    for (const group of PR_GROUPS) {
      const prRecord = byId.get(group.prId);
      const reviewRecord = byId.get(group.reviewId);
      if (!prRecord || !reviewRecord) throw new Error(`GitHub fixture group ${group.prId} is incomplete.`);
      const matches = pulls.filter((pull) => hasFixtureMarker(pull.body, prRecord.id));
      if (matches.length > 1) throw new Error(`GitHub conflict: multiple PRs claim ${prRecord.id}.`);
      if (matches[0] && matches[0].head.ref !== group.branch) {
        throw new Error(`GitHub conflict: ${prRecord.id} is attached to a non-deterministic branch.`);
      }
      const branchCollision = pulls.some(
        (pull) => pull.head.ref === group.branch && !hasFixtureMarker(pull.body, prRecord.id),
      );
      if (branchCollision) throw new Error(`GitHub conflict: branch ${group.branch} belongs to another PR.`);
      const titleCollision = pulls.some(
        (pull) => pull.title === fixtureTitle(prRecord) && !hasFixtureMarker(pull.body, prRecord.id),
      );
      if (titleCollision) throw new Error(`GitHub conflict: an unowned PR matches ${prRecord.id}.`);

      let pull = matches[0];
      if (!pull) {
        await ensureOwnedBranch(
          context,
          config.GITHUB_TOKEN,
          repoPath,
          repositoryInfo.default_branch,
          group.branch,
          prRecord,
        );
        pull = (await githubJson<GitHubPull>(context, config.GITHUB_TOKEN, `${repoPath}/pulls`, {
          method: "POST",
          body: JSON.stringify({
            title: fixtureTitle(prRecord),
            body: fixtureBody(prRecord),
            head: group.branch,
            base: repositoryInfo.default_branch,
            draft: true,
          }),
        })).data;
        pulls.push(pull);
        created += 1;
      } else {
        reused += 1;
      }
      entries.push({
        fixtureId: prRecord.id,
        provider: "github",
        providerId: String(pull.id),
        url: pull.html_url,
        occurredAt: prRecord.occurredAt,
        updatedAt: new Date().toISOString(),
      });

      const reviews = await listReviews(context, config.GITHUB_TOKEN, repoPath, pull.number);
      const reviewMatches = reviews.filter((review) => hasFixtureMarker(review.body, reviewRecord.id));
      if (reviewMatches.length > 1) {
        throw new Error(`GitHub conflict: multiple reviews claim ${reviewRecord.id}.`);
      }
      let review = reviewMatches[0];
      if (!review) {
        review = (await githubJson<GitHubReview>(
          context,
          config.GITHUB_TOKEN,
          `${repoPath}/pulls/${pull.number}/reviews`,
          {
            method: "POST",
            body: JSON.stringify({ body: fixtureBody(reviewRecord), event: "COMMENT" }),
          },
        )).data;
        created += 1;
      } else {
        reused += 1;
      }
      entries.push({
        fixtureId: reviewRecord.id,
        provider: "github",
        providerId: String(review.id),
        url: review.html_url ?? `${pull.html_url}#pullrequestreview-${review.id}`,
        occurredAt: reviewRecord.occurredAt,
        updatedAt: new Date().toISOString(),
      });
    }

    return { provider: "github", expected: records.length, created, reused, entries };
  },
};
