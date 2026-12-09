import { describe, expect, it } from "vitest";
import { dbUrlAdvice, describeDbUrl } from "../lib/db-url";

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
