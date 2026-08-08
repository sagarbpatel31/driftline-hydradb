import type { EvidenceRecord } from "../../../src/lib/types";
import { redactSecrets, requiredEnvironment, type Environment } from "../../env";
import { commentMarker, fixtureBody, fixtureTitle, hasFixtureMarker } from "../markers";
import { requestJson, type RetryDirective } from "../http";
import type { ProviderAdapter, SeedContext, SeedStateEntry } from "../types";

interface LinearPageInfo { hasNextPage: boolean; endCursor?: string | null }
interface LinearComment { id: string; body: string; url?: string }
interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  description?: string | null;
  url: string;
}
interface LinearGraphQLError {
  message?: unknown;
  extensions?: {
    code?: unknown;
    retryAfter?: unknown;
  };
}
interface LinearEnvelope<T> { data?: T; errors?: LinearGraphQLError[] }
interface LinearIssuePage {
  issues: { nodes: LinearIssue[]; pageInfo: LinearPageInfo };
}
interface LinearCommentPage {
  issue: { comments: { nodes: LinearComment[]; pageInfo: LinearPageInfo } };
}

const ISSUE_QUERY = `query DriftlineIssues($teamId: ID!, $projectId: ID!, $after: String) {
  issues(first: 100, after: $after, filter: { team: { id: { eq: $teamId } }, project: { id: { eq: $projectId } } }) {
    nodes { id identifier title description url }
    pageInfo { hasNextPage endCursor }
  }
}`;

function secondsToMilliseconds(value: unknown): number | undefined {
  const seconds = typeof value === "number" || typeof value === "string"
    ? Number(value)
    : Number.NaN;
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : undefined;
}

function linearErrorSummary(
  errors: readonly LinearGraphQLError[],
  env: Environment,
): string {
  return errors
    .slice(0, 3)
    .map((error) => {
      const code = typeof error.extensions?.code === "string"
        ? error.extensions.code
        : "UNKNOWN";
      const message = typeof error.message === "string"
        ? redactSecrets(error.message, env)
        : "No upstream message";
      return `${code}: ${message}`;
    })
    .join("; ");
}

async function linearRateLimitRetry(response: Response): Promise<RetryDirective | undefined> {
  if (response.status !== 400) return undefined;
  let envelope: LinearEnvelope<unknown>;
  try {
    envelope = await response.json() as LinearEnvelope<unknown>;
  } catch {
    return undefined;
  }
  const rateLimit = envelope.errors?.find(
    (error) => error.extensions?.code === "RATELIMITED",
  );
  if (!rateLimit) return undefined;
  const retryAfter =
    secondsToMilliseconds(rateLimit.extensions?.retryAfter) ??
    secondsToMilliseconds(response.headers.get("retry-after"));
  return { retry: true, delayMs: retryAfter };
}

async function linearGraphql<T>(
  context: SeedContext,
  apiKey: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const { data } = await requestJson<LinearEnvelope<T>>(
    context.fetchImpl,
    "https://api.linear.app/graphql",
    {
      method: "POST",
      headers: { Authorization: apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    },
    {
      provider: "Linear",
      sleep: context.sleep,
      retryResponse: linearRateLimitRetry,
    },
  );
  if (data.errors?.length) {
    throw new Error(
      `Linear GraphQL operation was rejected (${linearErrorSummary(data.errors, context.env)}).`,
    );
  }
  if (!data.data) throw new Error("Linear GraphQL operation returned no data.");
  return data.data;
}

async function listIssues(
  context: SeedContext,
  apiKey: string,
  teamId: string,
  projectId: string,
): Promise<LinearIssue[]> {
  const issues: LinearIssue[] = [];
  let after: string | null = null;
  const cursors = new Set<string>();
  for (let page = 0; page < 100; page += 1) {
    const data: LinearIssuePage = await linearGraphql<LinearIssuePage>(
      context,
      apiKey,
      ISSUE_QUERY,
      { teamId, projectId, after },
    );
    issues.push(...data.issues.nodes);
    if (!data.issues.pageInfo.hasNextPage) return issues;
    if (page === 99) {
      throw new Error("Linear issue pagination exceeded the 100-page safety limit.");
    }
    const next: string | null | undefined = data.issues.pageInfo.endCursor;
    if (!next || cursors.has(next)) throw new Error("Linear pagination returned an invalid cursor.");
    cursors.add(next);
    after = next;
  }
  throw new Error("Linear issue pagination did not complete.");
}

async function listComments(
  context: SeedContext,
  apiKey: string,
  issueId: string,
): Promise<LinearComment[]> {
  const comments: LinearComment[] = [];
  let after: string | null = null;
  const cursors = new Set<string>();
  for (let page = 0; page < 100; page += 1) {
    const data: LinearCommentPage = await linearGraphql<LinearCommentPage>(
      context,
      apiKey,
      `query DriftlineComments($issueId: String!, $after: String) {
        issue(id: $issueId) { comments(first: 100, after: $after) {
          nodes { id body url }
          pageInfo { hasNextPage endCursor }
        } }
      }`,
      { issueId, after },
    );
    comments.push(...data.issue.comments.nodes);
    if (!data.issue.comments.pageInfo.hasNextPage) return comments;
    if (page === 99) {
      throw new Error("Linear comment pagination exceeded the 100-page safety limit.");
    }
    const next: string | null | undefined = data.issue.comments.pageInfo.endCursor;
    if (!next || cursors.has(next)) throw new Error("Linear comment pagination returned an invalid cursor.");
    cursors.add(next);
    after = next;
  }
  throw new Error("Linear comment pagination did not complete.");
}

export const linearAdapter: ProviderAdapter = {
  provider: "linear",
  requiredEnvironment: ["LINEAR_API_KEY", "LINEAR_TEAM_ID", "LINEAR_PROJECT_ID"],

  async apply(records: readonly EvidenceRecord[], context: SeedContext) {
    const config = requiredEnvironment(context.env, this.requiredEnvironment, "Linear seeding");
    const remote = await listIssues(
      context,
      config.LINEAR_API_KEY,
      config.LINEAR_TEAM_ID,
      config.LINEAR_PROJECT_ID,
    );
    const entries: SeedStateEntry[] = [];
    let created = 0;
    let reused = 0;

    for (const record of records) {
      const matches = remote.filter((issue) => hasFixtureMarker(issue.description, record.id));
      if (matches.length > 1) throw new Error(`Linear conflict: multiple issues claim ${record.id}.`);
      const titleCollision = remote.some(
        (issue) => issue.title === fixtureTitle(record) && !hasFixtureMarker(issue.description, record.id),
      );
      if (titleCollision) throw new Error(`Linear conflict: an unowned issue matches ${record.id}.`);
      let issue = matches[0];
      if (!issue) {
        const result = await linearGraphql<{
          issueCreate: { success: boolean; issue?: LinearIssue };
        }>(
          context,
          config.LINEAR_API_KEY,
          `mutation DriftlineIssueCreate($input: IssueCreateInput!) {
            issueCreate(input: $input) { success issue { id identifier title description url } }
          }`,
          {
            input: {
              teamId: config.LINEAR_TEAM_ID,
              projectId: config.LINEAR_PROJECT_ID,
              title: fixtureTitle(record),
              description: fixtureBody(record),
            },
          },
        );
        if (!result.issueCreate.success || !result.issueCreate.issue) {
          throw new Error(`Linear did not create ${record.id}.`);
        }
        issue = result.issueCreate.issue;
        remote.push(issue);
        created += 1;
      } else {
        reused += 1;
      }

      const comments = await listComments(context, config.LINEAR_API_KEY, issue.id);
      const expectedComment = commentMarker(record);
      const commentIdMarker = `fixture_comment_id=${record.id}-comment`;
      const commentClaims = comments.filter(
        (comment) =>
          comment.body.includes(commentIdMarker) || hasFixtureMarker(comment.body, record.id),
      );
      const commentMatches = commentClaims.filter(
        (comment) =>
          comment.body.includes(commentIdMarker) && hasFixtureMarker(comment.body, record.id),
      );
      if (commentClaims.length > 1) {
        throw new Error(`Linear conflict: multiple comments claim ${record.id}.`);
      }
      if (commentClaims.length === 1 && commentMatches.length === 0) {
        throw new Error(`Linear conflict: the comment claiming ${record.id} has an incomplete ownership marker.`);
      }
      if (commentMatches.length === 0) {
        const result = await linearGraphql<{
          commentCreate: { success: boolean; comment?: LinearComment };
        }>(
          context,
          config.LINEAR_API_KEY,
          `mutation DriftlineCommentCreate($input: CommentCreateInput!) {
            commentCreate(input: $input) { success comment { id body url } }
          }`,
          { input: { issueId: issue.id, body: expectedComment } },
        );
        if (!result.commentCreate.success || !result.commentCreate.comment) {
          throw new Error(`Linear did not create the comment for ${record.id}.`);
        }
      }

      entries.push({
        fixtureId: record.id,
        provider: "linear",
        providerId: issue.id,
        url: issue.url,
        occurredAt: record.occurredAt,
        updatedAt: new Date().toISOString(),
      });
    }

    return { provider: "linear", expected: records.length, created, reused, entries };
  },
};
