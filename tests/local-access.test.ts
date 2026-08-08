import { afterEach, describe, expect, it, vi } from "vitest";

import {
  isLocalDevelopmentRequest,
  isLocalHostname,
} from "../src/lib/local-access";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("local-only live surfaces", () => {
  it.each(["localhost", "demo.localhost", "127.0.0.1", "::1"])(
    "recognizes %s as local",
    (hostname) => expect(isLocalHostname(hostname)).toBe(true),
  );

  it("rejects public hosts and every production request", () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(
      isLocalDevelopmentRequest("https://driftline.example/api/hydra/readiness"),
    ).toBe(false);
    expect(
      isLocalDevelopmentRequest("http://localhost:3000/api/hydra/readiness"),
    ).toBe(true);

    vi.stubEnv("NODE_ENV", "production");
    expect(
      isLocalDevelopmentRequest("http://localhost:3000/api/hydra/readiness"),
    ).toBe(false);
  });

  it("accepts same-origin browser requests and headerless local CLI requests", () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(
      isLocalDevelopmentRequest(
        new Request("http://127.0.0.1:3000/api/investigate", {
          method: "POST",
          headers: { Origin: "http://127.0.0.1:3000" },
        }),
      ),
    ).toBe(true);
    expect(
      isLocalDevelopmentRequest(
        new Request("http://127.0.0.1:3000/api/hydra/readiness"),
      ),
    ).toBe(true);
  });

  it("rejects cross-origin, malformed, and public-target requests", () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(
      isLocalDevelopmentRequest(
        new Request("http://127.0.0.1:3000/api/investigate", {
          headers: { Origin: "http://127.0.0.1:3001" },
        }),
      ),
    ).toBe(false);
    expect(
      isLocalDevelopmentRequest(
        new Request("http://127.0.0.1:3000/api/investigate", {
          headers: { Origin: "https://attacker.example" },
        }),
      ),
    ).toBe(false);
    expect(
      isLocalDevelopmentRequest(
        new Request("https://attacker.example/api/investigate"),
      ),
    ).toBe(false);
    expect(isLocalDevelopmentRequest("file:///tmp/driftline")).toBe(false);
    expect(isLocalDevelopmentRequest("http://user:pass@127.0.0.1:3000/api")).toBe(false);
  });
});
