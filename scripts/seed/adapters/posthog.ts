import type { EvidenceRecord } from "../../../src/lib/types";
import { isLocalHostname } from "../../../src/lib/local-access";
import { requiredEnvironment } from "../../env";
import { fixtureBody, fixtureTitle, hasFixtureMarker } from "../markers";
import { requestJson } from "../http";
import type { ProviderAdapter, SeedContext, SeedStateEntry } from "../types";

interface PostHogAnnotation {
  id: number | string;
  content: string;
  date_marker?: string;
}
interface PostHogPage {
  results: PostHogAnnotation[];
  next?: string | null;
}

function postHogBase(host: string, nodeEnvironment: string | undefined): string {
  let parsed: URL;
  try {
    parsed = new URL(host);
  } catch {
    throw new Error("POSTHOG_HOST must be a valid URL.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("POSTHOG_HOST must not contain URL credentials.");
  }
  const explicitLoopbackDevelopment =
    nodeEnvironment === "development" && isLocalHostname(parsed.hostname);
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && explicitLoopbackDevelopment)
  ) {
    throw new Error(
      "POSTHOG_HOST must use HTTPS unless it is an explicit loopback development endpoint.",
    );
  }
  if (parsed.search || parsed.hash) {
    throw new Error("POSTHOG_HOST must not contain a query string or fragment.");
  }
  return parsed.toString().replace(/\/+$/, "");
}

function headers(apiKey: string): HeadersInit {
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

async function listAnnotations(
  context: SeedContext,
  base: string,
  projectId: string,
  apiKey: string,
): Promise<PostHogAnnotation[]> {
  const annotations: PostHogAnnotation[] = [];
  let next: string | null = `${base}/api/projects/${encodeURIComponent(projectId)}/annotations/?limit=100`;
  const visited = new Set<string>();
  for (let page = 0; next && page < 100; page += 1) {
    if (!next.startsWith(`${base}/`)) throw new Error("PostHog pagination escaped the configured host.");
    if (visited.has(next)) throw new Error("PostHog pagination returned a repeated URL.");
    visited.add(next);
    const data: PostHogPage = (await requestJson<PostHogPage>(
      context.fetchImpl,
      next,
      { method: "GET", headers: headers(apiKey) },
      { provider: "PostHog" },
    )).data;
    annotations.push(...(data.results ?? []));
    next = data.next ?? null;
    if (next && page === 99) {
      throw new Error("PostHog pagination exceeded the 100-page safety limit.");
    }
  }
  if (next) throw new Error("PostHog pagination did not complete.");
  return annotations;
}

export const posthogAdapter: ProviderAdapter = {
  provider: "posthog",
  requiredEnvironment: ["POSTHOG_HOST", "POSTHOG_PROJECT_ID", "POSTHOG_PERSONAL_API_KEY"],

  async apply(records: readonly EvidenceRecord[], context: SeedContext) {
    const config = requiredEnvironment(context.env, this.requiredEnvironment, "PostHog seeding");
    const base = postHogBase(config.POSTHOG_HOST, context.env.NODE_ENV);
    const remote = await listAnnotations(
      context,
      base,
      config.POSTHOG_PROJECT_ID,
      config.POSTHOG_PERSONAL_API_KEY,
    );
    const entries: SeedStateEntry[] = [];
    let created = 0;
    let reused = 0;

    for (const record of records) {
      const matches = remote.filter((annotation) => hasFixtureMarker(annotation.content, record.id));
      if (matches.length > 1) throw new Error(`PostHog conflict: multiple annotations claim ${record.id}.`);
      const titleCollision = remote.some(
        (annotation) =>
          (annotation.content.includes(fixtureTitle(record)) || annotation.content.includes(record.title)) &&
          !hasFixtureMarker(annotation.content, record.id),
      );
      if (titleCollision) throw new Error(`PostHog conflict: an unowned annotation matches ${record.id}.`);
      let annotation = matches[0];
      if (!annotation) {
        annotation = (await requestJson<PostHogAnnotation>(
          context.fetchImpl,
          `${base}/api/projects/${encodeURIComponent(config.POSTHOG_PROJECT_ID)}/annotations/`,
          {
            method: "POST",
            headers: headers(config.POSTHOG_PERSONAL_API_KEY),
            body: JSON.stringify({
              content: fixtureBody(record),
              date_marker: record.occurredAt,
              scope: "project",
            }),
          },
          { provider: "PostHog" },
        )).data;
        remote.push(annotation);
        created += 1;
      } else {
        reused += 1;
      }
      entries.push({
        fixtureId: record.id,
        provider: "posthog",
        providerId: String(annotation.id),
        url: `${base}/project/${encodeURIComponent(config.POSTHOG_PROJECT_ID)}/annotations`,
        occurredAt: record.occurredAt,
        updatedAt: new Date().toISOString(),
      });
    }

    return { provider: "posthog", expected: records.length, created, reused, entries };
  },
};
