import { beforeEach, describe, expect, it } from "vitest";
import { api, resetDb, signup, CONSENTS } from "./helpers";

const NATIVE = { "x-homeledger-app": "tenant", "x-homeledger-client": "native" };
const TENANT = { "x-homeledger-app": "tenant" };

async function nativeLogin(email = "t@example.com") {
  await signup("TENANT", { email });
  const res = await api().post("/auth/login").set(NATIVE).send({ email, password: "password123" });
  expect(res.status).toBe(200);
  return res;
}

describe("native app sessions (X-HomeLedger-Client: native)", () => {
  beforeEach(resetDb);

  it("returns the refresh token in the body and sets no cookie", async () => {
    const res = await nativeLogin();
    expect(res.body.accessToken).toBeTruthy();
    expect(typeof res.body.refreshToken).toBe("string");
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.headers["cache-control"]).toBe("no-store");

    const reg = await api()
      .post("/auth/register")
      .set(NATIVE)
      .send({ name: "Neha", email: "neha@example.com", password: "password123", role: "TENANT", ...CONSENTS });
    expect(reg.status).toBe(201);
    expect(reg.body.refreshToken).toBeTruthy();
  });

  it("browsers still get only the cookie", async () => {
    await signup("TENANT", { email: "b@example.com" });
    const res = await api().post("/auth/login").set(TENANT).send({ email: "b@example.com", password: "password123" });
    expect(res.body.refreshToken).toBeUndefined();
    expect(String(res.headers["set-cookie"])).toMatch(/hl_rt_tenant=/);
  });

  it("refreshes with the body token, rotates it, and revokes the family on reuse", async () => {
    const first = (await nativeLogin()).body.refreshToken as string;
    const r1 = await api().post("/auth/refresh").set(NATIVE).send({ refreshToken: first });
    expect(r1.status).toBe(200);
    const second = r1.body.refreshToken as string;
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);

    const { prisma } = await import("../lib/prisma");
    // Pretend the first token was rotated a minute ago, outside the grace window.
    await prisma.refreshToken.updateMany({ where: { replacedBy: { not: null } }, data: { revokedAt: new Date(Date.now() - 60_000) } });
    expect((await api().post("/auth/refresh").set(NATIVE).send({ refreshToken: first })).status).toBe(401);
    expect((await api().post("/auth/refresh").set(NATIVE).send({ refreshToken: second })).status).toBe(401);
  });

  it("never reads the browser cookie in native mode", async () => {
    const { cookie } = await signup("TENANT", { email: "c@example.com" });
    const res = await api().post("/auth/refresh").set(NATIVE).set("Cookie", cookie);
    expect(res.status).toBe(401);
    const bad = await api().post("/auth/refresh").set(NATIVE).send({ refreshToken: "short" });
    expect(bad.status).toBe(401);
  });

  it("logs out with the body token", async () => {
    const token = (await nativeLogin()).body.refreshToken as string;
    const out = await api().post("/auth/logout").set(NATIVE).send({ refreshToken: token });
    expect(out.status).toBe(204);
    const after = await api().post("/auth/refresh").set(NATIVE).send({ refreshToken: token });
    expect(after.status).toBe(401);
  });

  it("keeps the phone signed in after a password change made on it", async () => {
    const res = await nativeLogin();
    const change = await api()
      .post("/auth/password/change")
      .set(NATIVE)
      .auth(res.body.accessToken, { type: "bearer" })
      .send({ currentPassword: "password123", newPassword: "newpassword456", refreshToken: res.body.refreshToken });
    expect(change.status).toBe(204);
    const after = await api().post("/auth/refresh").set(NATIVE).send({ refreshToken: res.body.refreshToken });
    expect(after.status).toBe(200);
  });

  it("allows the mobile app's header in CORS preflights (Expo web preview)", async () => {
    const res = await api()
      .options("/auth/login")
      .set("Origin", "http://localhost:8081")
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "content-type,x-homeledger-app,x-homeledger-client");
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:8081");
    expect(String(res.headers["access-control-allow-headers"]).toLowerCase()).toContain("x-homeledger-client");
  });
});
