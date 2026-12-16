import { describe, expect, it } from "vitest";
import { demoSeedRefusal, weakSecretReason } from "../lib/secret-checks";

describe("production secret checks", () => {
  it("refuses the .env.example placeholder and other weak values", () => {
    for (const v of ["change-me-access-secret-at-least-32-chars", "test-secret-test-secret-test-secret-1234", "mock-gateway-secret-not-for-production", "a".repeat(40), "abcabcabcabcabcabcabcabcabcabcabc"]) {
      expect(weakSecretReason(v)).not.toBeNull();
    }
  });

  it("accepts random secrets (base64 and hex)", () => {
    expect(weakSecretReason("q9Zt0rXkV2mB7sLhE4yWc1NfP8uJdA6gRiTo3KvQe5Hx+Yb/MnS=")).toBeNull();
    expect(weakSecretReason("3f9a1c7e5b2d4086af91c3e7d5b2a40f8e6c1d9b7a5f3e2c4d6b8a0f1e3c5d7b")).toBeNull();
  });
});

describe("demo seed guard", () => {
  const local = "postgresql://homeledger:homeledger@localhost:5432/homeledger";
  const remote = "postgresql://u:p@dpg-abc123-a.singapore-postgres.render.com/homeledger";

  it("allows a local database", () => {
    expect(demoSeedRefusal({ DATABASE_URL: local })).toBeNull();
    expect(demoSeedRefusal({ DATABASE_URL: "postgresql://homeledger:homeledger@127.0.0.1:5432/x" })).toBeNull();
  });

  it("refuses production and remote databases", () => {
    expect(demoSeedRefusal({ DATABASE_URL: local, NODE_ENV: "production" })).toMatch(/production/);
    expect(demoSeedRefusal({ DATABASE_URL: remote })).toMatch(/render\.com/);
    expect(demoSeedRefusal({})).toMatch(/missing/);
  });

  it("allows a remote database only when asked on purpose, never in production", () => {
    expect(demoSeedRefusal({ DATABASE_URL: remote, ALLOW_DEMO_SEED: "yes" })).toBeNull();
    expect(demoSeedRefusal({ DATABASE_URL: remote, ALLOW_DEMO_SEED: "yes", NODE_ENV: "production" })).not.toBeNull();
  });
});
