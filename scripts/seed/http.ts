export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface JsonResponse<T> {
  data: T;
  response: Response;
}

export class SeedHttpError extends Error {
  readonly status: number;
  readonly provider: string;

  constructor(provider: string, status: number, endpoint: string) {
    super(`${provider} request failed (${status}) at ${endpoint}.`);
    this.name = "SeedHttpError";
    this.status = status;
    this.provider = provider;
  }
}

export interface RequestJsonOptions {
  provider: string;
  retries?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  retryResponse?: (
    response: Response,
    attempt: number,
  ) => RetryDirective | undefined | Promise<RetryDirective | undefined>;
}

export interface RetryDirective {
  retry: boolean;
  delayMs?: number;
}

const MAX_RETRY_DELAY_MS = 60_000;

function endpointLabel(input: RequestInfo | URL): string {
  try {
    return new URL(String(input)).pathname;
  } catch {
    return "provider endpoint";
  }
}

async function defaultSleep(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function boundedRetryDelay(value: number | undefined): number | undefined {
  if (value === undefined) return 50;
  if (!Number.isFinite(value) || value < 0 || value > MAX_RETRY_DELAY_MS) {
    return undefined;
  }
  return Math.ceil(value);
}

function standardRetryDelay(response: Response, attempt: number): number | undefined {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return boundedRetryDelay(seconds * 1_000);
  }
  return boundedRetryDelay(50 * 2 ** attempt);
}

export async function requestJson<T>(
  fetchImpl: FetchLike,
  input: RequestInfo | URL,
  init: RequestInit,
  options: RequestJsonOptions,
): Promise<JsonResponse<T>> {
  const retries = Math.max(0, Math.min(2, options.retries ?? 1));
  const method = (init.method ?? "GET").toUpperCase();
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetchImpl(input, init);
    if (!response.ok && attempt < retries) {
      const custom = options.retryResponse
        ? await options.retryResponse(response.clone(), attempt)
        : undefined;
      const standardRetryable =
        custom === undefined &&
        (response.status === 429 ||
          (response.status === 503 && (method === "GET" || method === "HEAD")));
      const delay = custom?.retry
        ? boundedRetryDelay(custom.delayMs)
        : standardRetryable
          ? standardRetryDelay(response, attempt)
          : undefined;
      if ((custom?.retry || standardRetryable) && delay !== undefined) {
        await (options.sleep ?? defaultSleep)(delay);
        continue;
      }
    }
    if (!response.ok) {
      throw new SeedHttpError(options.provider, response.status, endpointLabel(input));
    }
    if (response.status === 204) return { data: undefined as T, response };
    try {
      return { data: (await response.json()) as T, response };
    } catch {
      throw new SeedHttpError(options.provider, response.status, endpointLabel(input));
    }
  }
}
