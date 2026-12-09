import { describe, expect, it } from "vitest";
import { dbUrlAdvice, describeDbUrl, diagnoseDbTimings } from "../lib/db-url";

describe("describeDbUrl", () => {
  it("spots a Render External Database URL and never returns the password", () => {
    const info = describeDbUrl("postgresql://u:secret@dpg-abc123-a.singapore-postgres.render.com/homeledger?sslmode=require");
    expect(info).toEqual({ host: "dpg-abc123-a.singapore-postgres.render.com", sslmode: "require", renderExternal: true, renderInternal: false });
    expect(JSON.stringify(info)).not.toContain("secret");
    expect(dbUrlAdvice(info, true)).toMatch(/Internal Database URL/);
    expect(dbUrlAdvice(info, false)).toBeNull();
  });

  it("accepts a Render Internal Database URL", () => {
    const info = describeDbUrl("postgresql://u:p@dpg-abc123-a/homeledger");
    expect(info?.renderInternal).toBe(true);
    expect(dbUrlAdvice(info, true)).toBeNull();
  });

  it("handles a missing or broken URL", () => {
    expect(describeDbUrl(undefined)).toBeNull();
    expect(describeDbUrl("not a url")).toBeNull();
  });
});

describe("diagnoseDbTimings", () => {
  it("is quiet when the database is close and fast", () => {
    expect(diagnoseDbTimings({ connectMs: 40, rttMs: 1, prismaCpuMs: 200, prismaMs: 260 })).toBeNull();
  });

  it("blames distance when round trips are slow", () => {
    expect(diagnoseDbTimings({ connectMs: 1500, rttMs: 220, prismaCpuMs: 200, prismaMs: 600 })).toMatch(/same region/);
  });

  it("blames CPU when start-up wall time tracks CPU on a tiny instance", () => {
    const hint = diagnoseDbTimings({ connectMs: 60, rttMs: 2, prismaCpuMs: 220, prismaMs: 2600 });
    expect(hint).toMatch(/short of CPU/);
    expect(hint).not.toMatch(/same region/);
  });
});
