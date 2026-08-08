type RuntimeEnvironment = Record<string, string | undefined>;

export interface LocalRequestLike {
  url: string;
  headers: Pick<Headers, "get">;
}

export function isLocalHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "127.0.0.1" ||
    normalized === "::1"
  );
}

function localHttpUrl(value: string): URL | undefined {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username || parsed.password) return undefined;
    return isLocalHostname(parsed.hostname) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Phase 2 live surfaces are intentionally loopback-only and disabled in
 * production. The dev/start commands bind the actual listener to 127.0.0.1;
 * this URL check is defense in depth, not a substitute for that network bind.
 * Browser requests with an Origin must be same-origin, while headerless local
 * CLI requests remain supported.
 */
export function isLocalDevelopmentRequest(
  request: string | LocalRequestLike,
  env: RuntimeEnvironment = process.env,
): boolean {
  if (env.NODE_ENV === "production") return false;
  const requestUrl = typeof request === "string" ? request : request.url;
  const target = localHttpUrl(requestUrl);
  if (!target) return false;
  if (typeof request === "string") return true;

  const origin = request.headers.get("origin");
  if (!origin) return true;
  const originUrl = localHttpUrl(origin);
  return originUrl?.origin === target.origin;
}
