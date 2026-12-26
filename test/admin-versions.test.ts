import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { version } from "../package.json";
import { forgetVersions } from "../modules/admin/system";
import { api, makeAdmin, resetDb } from "./helpers";

beforeEach(async () => {
  await resetDb();
  forgetVersions();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("GET /admin/system/versions", () => {
  it("needs an admin", async () => {
    expect((await api().get("/admin/system/versions")).status).toBe(401);
  });

  it("returns the API version and what the tenant and owner apps publish", async () => {
    vi.stubEnv("RENDER_GIT_COMMIT", "abcdef1234567890");
    const fetchMock = vi.fn(async (url: string) =>
      url.includes(":3001") ? Response.json({ version: "0.2.0", commit: "1234567" }) : Response.json({ version: "0.3.0", commit: null }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { token } = await makeAdmin("SUPPORT");
    const res = await api().get("/admin/system/versions").auth(token, { type: "bearer" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      api: { version, commit: "abcdef1" },
      tenant: { version: "0.3.0", commit: null },
      owner: { version: "0.2.0", commit: "1234567" },
    });
    expect(fetchMock.mock.calls.map((c) => c[0]).sort()).toEqual(["http://localhost:3000/version.json", "http://localhost:3001/version.json"]);
  });

  it("shows an app it can't reach as null instead of failing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("down"); }));
    const { token } = await makeAdmin("FINANCE");
    const res = await api().get("/admin/system/versions").auth(token, { type: "bearer" });
    expect(res.status).toBe(200);
    expect(res.body.tenant).toBeNull();
    expect(res.body.owner).toBeNull();
    expect(res.body.api.version).toBe(version);
  });
});
