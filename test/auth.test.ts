import { beforeEach, describe, expect, it } from "vitest";
import { api, resetDb, signup, CONSENTS } from "./helpers";

const OWNER = { "x-homeledger-app": "owner" };
const TENANT = { "x-homeledger-app": "tenant" };

describe("auth", () => {
  beforeEach(resetDb);

  it("registers, returns access token and sets an httpOnly refresh cookie", async () => {
    const res = await api()
      .post("/auth/register")
      .set(OWNER)
      .send({ name: "Asha", email: "Asha@Example.com", password: "password123", role: "OWNER", ...CONSENTS });
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({ email: "asha@example.com", role: "OWNER" });
    expect(res.body.user.passwordHash).toBeUndefined();
    expect(res.body.accessToken).toBeTruthy();
    const cookie = String(res.headers["set-cookie"]);
    expect(cookie).toMatch(/hl_rt_owner=/);
    expect(cookie).toMatch(/HttpOnly/);
  });

  it("requires the app header", async () => {
    const res = await api().post("/auth/login").send({ email: "a@b.com", password: "x" });
    expect(res.status).toBe(400);
  });

  it("rejects registering an owner from the tenant app and admin from anywhere", async () => {
    const a = await api().post("/auth/register").set(TENANT).send({ name: "X Y", email: "x@y.com", password: "password123", role: "OWNER", ...CONSENTS });
    expect(a.status).toBe(403);
    const b = await api().post("/auth/register").set(OWNER).send({ name: "X Y", email: "x@y.com", password: "password123", role: "ADMIN", ...CONSENTS });
    expect(b.status).toBe(400);
  });

  it("rejects duplicate email", async () => {
    await signup("TENANT", { email: "dup@example.com" });
    const res = await api().post("/auth/register").set(TENANT).send({ name: "Dup", email: "dup@example.com", password: "password123", role: "TENANT", ...CONSENTS });
    expect(res.status).toBe(409);
  });

  it("logs in only from the matching app", async () => {
    await signup("TENANT", { email: "t@example.com" });
    const wrong = await api().post("/auth/login").set(OWNER).send({ email: "t@example.com", password: "password123" });
    expect(wrong.status).toBe(403);
    expect(wrong.body.error.message).toBe("This email has a tenant account, not an owner account. Create an owner account here, or sign in from the tenant app.");
    await signup("OWNER", { email: "o@example.com" });
    const wrongOwner = await api().post("/auth/login").set(TENANT).send({ email: "o@example.com", password: "password123" });
    expect(wrongOwner.body.error.message).toBe("This email has an owner account, not a tenant account. Create a tenant account here, or sign in from the owner app.");
    // Wrong password for the other account: same answer as any wrong login, nothing about the other role.
    const guess = await api().post("/auth/login").set(TENANT).send({ email: "o@example.com", password: "nope-nope" });
    expect(guess.status).toBe(401);
    const ok = await api().post("/auth/login").set(TENANT).send({ email: "t@example.com", password: "password123" });
    expect(ok.status).toBe(200);
    const bad = await api().post("/auth/login").set(TENANT).send({ email: "t@example.com", password: "nope-nope" });
    expect(bad.status).toBe(401);
  });

  it("/auth/me works with the access token", async () => {
    const { token } = await signup("OWNER");
    const res = await api().get("/auth/me").auth(token, { type: "bearer" });
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe("OWNER");
    expect((await api().get("/auth/me")).status).toBe(401);
    expect((await api().get("/auth/me").auth("garbage", { type: "bearer" })).status).toBe(401);
  });

  it("rotates refresh tokens and revokes the family on reuse", async () => {
    const { cookie } = await signup("TENANT");
    const r1 = await api().post("/auth/refresh").set(TENANT).set("Cookie", cookie);
    expect(r1.status).toBe(200);
    expect(r1.body.accessToken).toBeTruthy();
    const cookie2 = String(r1.headers["set-cookie"]).split(";")[0];
    expect(cookie2).not.toBe(cookie.split(";")[0]);

    // Second rotation works with the new token
    const r2 = await api().post("/auth/refresh").set(TENANT).set("Cookie", cookie2);
    expect(r2.status).toBe(200);
    const cookie3 = String(r2.headers["set-cookie"]).split(";")[0];

    // Replaying an old token inside the grace window is refused but doesn't nuke the family
    expect((await api().post("/auth/refresh").set(TENANT).set("Cookie", cookie2)).status).toBe(401);
    expect((await api().post("/auth/refresh").set(TENANT).set("Cookie", cookie3)).status).toBe(200);
  });

  it("revokes the whole family when a long-rotated token is replayed", async () => {
    const { prisma } = await import("../lib/prisma");
    const { cookie } = await signup("TENANT");
    const r1 = await api().post("/auth/refresh").set(TENANT).set("Cookie", cookie);
    const latest = String(r1.headers["set-cookie"]).split(";")[0];
    // Pretend the first token was rotated a minute ago
    await prisma.refreshToken.updateMany({ where: { replacedBy: { not: null } }, data: { revokedAt: new Date(Date.now() - 60_000) } });
    expect((await api().post("/auth/refresh").set(TENANT).set("Cookie", cookie)).status).toBe(401);
    // The legit latest token is now dead too
    expect((await api().post("/auth/refresh").set(TENANT).set("Cookie", latest)).status).toBe(401);
  });

  it("refresh cookie from one app does not work in the other", async () => {
    const { cookie } = await signup("TENANT");
    const value = cookie.split(";")[0].split("=")[1];
    const res = await api().post("/auth/refresh").set(OWNER).set("Cookie", `hl_rt_owner=${value}`);
    expect(res.status).toBe(401);
  });

  it("logout revokes the refresh token", async () => {
    const { cookie } = await signup("OWNER");
    expect((await api().post("/auth/logout").set(OWNER).set("Cookie", cookie)).status).toBe(204);
    expect((await api().post("/auth/refresh").set(OWNER).set("Cookie", cookie)).status).toBe(401);
  });
});
