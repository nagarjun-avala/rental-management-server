import { describe, expect, it } from "vitest";
import { corsOriginsFor } from "../config";
import { toCsv } from "../modules/documents/service";
import { REDACT_PATHS } from "../lib/logger";

describe("CORS origins", () => {
  it("keeps the local defaults outside production", () => {
    expect(corsOriginsFor(undefined, false)).toEqual(["http://localhost:3000", "http://localhost:3001", "http://localhost:3002", "http://localhost:8081"]);
  });
  it("keeps only https hosts in production and has no default", () => {
    expect(corsOriginsFor(undefined, true)).toEqual([]);
    expect(corsOriginsFor("https://owner.example.in, http://owner.example.in, http://localhost:3001, https://localhost:3000, *, https://*.vercel.app", true)).toEqual(["https://owner.example.in"]);
  });
});

describe("CSV formula guard", () => {
  const cell = (v: string | number) => toCsv(["x"], [[v]]).split("\n")[1];
  it("neutralises formula-looking text, including ones starting with a number sign", () => {
    expect(cell("=1+1")).toBe("'=1+1");
    expect(cell("-1+cmd")).toBe("'-1+cmd");
    expect(cell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(cell("|calc")).toBe("'|calc");
  });
  it("leaves plain numbers alone", () => {
    expect(cell(-1250)).toBe("-1250");
    expect(cell("-12.50")).toBe("-12.50");
    expect(cell("Asha")).toBe("Asha");
  });
});

describe("log redaction", () => {
  it("covers mail and key secrets", () => {
    for (const k of ["SMTP_PASS", "RESEND_API_KEY", "PAN_HASH_KEY", "LINK_SIGNING_KEY"]) expect(REDACT_PATHS).toContain(k);
  });
});
