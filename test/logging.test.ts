import { Writable } from "node:stream";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { REDACT_PATHS } from "../lib/logger";
import { api } from "./helpers";

function capture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(JSON.parse(chunk.toString()));
      cb();
    },
  });
  return { log: pino({ redact: { paths: REDACT_PATHS, censor: "[redacted]" } }, stream), lines };
}

describe("logging", () => {
  it("returns a generated X-Request-Id on every response", async () => {
    const res = await api().get("/health");
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("honours a well-formed incoming X-Request-Id and replaces a malformed one", async () => {
    const ok = await api().get("/health").set("X-Request-Id", "render-abc.123");
    expect(ok.headers["x-request-id"]).toBe("render-abc.123");
    const bad = await api().get("/health").set("X-Request-Id", "bad id INJECTED <script>");
    expect(bad.headers["x-request-id"]).not.toContain("INJECTED");
    expect(bad.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("lets browsers read the request ID across origins", async () => {
    const res = await api().get("/health").set("Origin", "http://localhost:3000");
    expect(res.headers["access-control-expose-headers"]).toContain("X-Request-Id");
  });

  it("redacts secrets and personal data", () => {
    const { log, lines } = capture();
    log.info({
      password: "hunter2",
      user: { phone: "9876543210", pan: "ABCDE1234F", name: "Asha" },
      body: { payout: { accountNumber: "123456789012" }, razorpay_signature: "sig" },
      req: { headers: { authorization: "Bearer x", cookie: "hl_rt=y", "x-razorpay-signature": "z", host: "api" } },
      env: { RAZORPAY_KEY_SECRET: "rzp", DATABASE_URL: "postgres://u:p@h/db" },
    });
    const out = JSON.stringify(lines[0]);
    for (const secret of ["hunter2", "9876543210", "ABCDE1234F", "123456789012", "Bearer x", "hl_rt=y", "rzp", "postgres://"]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain("Asha");
    expect(out).toContain('"host":"api"');
  });
});
