import jwt from "jsonwebtoken";
import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { api, makeAdmin, resetDb, signup } from "./helpers";

const SECRET = process.env.JWT_ACCESS_SECRET!;
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

/** Only owner/tenant access tokens may reach owner/tenant routes; anything else signed with the same secret is refused. */
describe("user routes accept only owner and tenant access tokens", () => {
  beforeEach(resetDb);

  it("rejects an admin's 2FA sign-in ticket (issued before the code is checked)", async () => {
    const { admin } = await makeAdmin();
    await prisma.admin.update({ where: { id: admin.id }, data: { totpEnabledAt: new Date() } });
    const step1 = await api().post("/admin/auth/login").set("x-homeledger-app", "admin").send({ email: admin.email, password: "password123" });
    expect(step1.body.twoFactorRequired).toBe(true);
    const ticket = step1.body.challengeToken as string;

    expect((await api().get("/leases").set(bearer(ticket))).status).toBe(401);
    expect((await api().get("/auth/me").set(bearer(ticket))).status).toBe(401);
    expect((await api().get("/invoices").set(bearer(ticket))).status).toBe(401);
  });

  it("rejects an admin access token", async () => {
    const { token } = await makeAdmin();
    expect((await api().get("/leases").set(bearer(token))).status).toBe(401);
  });

  it("rejects tokens without typ, with a mismatched audience, or another algorithm", async () => {
    const { user } = await signup("TENANT");
    const opts = { issuer: "homeledger", expiresIn: 300 } as const;
    const noTyp = jwt.sign({ sub: user.id, role: "TENANT", app: "tenant" }, SECRET, { ...opts, audience: "tenant" });
    const wrongAud = jwt.sign({ typ: "user", sub: user.id, role: "TENANT", app: "tenant" }, SECRET, { ...opts, audience: "owner" });
    const wrongRole = jwt.sign({ typ: "user", sub: user.id, role: "OWNER", app: "tenant" }, SECRET, { ...opts, audience: "tenant" });
    const hs512 = jwt.sign({ typ: "user", sub: user.id, role: "TENANT", app: "tenant" }, SECRET, { ...opts, audience: "tenant", algorithm: "HS512" });
    for (const t of [noTyp, wrongAud, wrongRole, hs512]) {
      expect((await api().get("/leases").set(bearer(t))).status).toBe(401);
    }
  });

  it("still accepts a normal tenant token", async () => {
    const { token } = await signup("TENANT");
    const res = await api().get("/leases").set(bearer(token));
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([]);
  });
});

describe("account state and refresh cookies", () => {
  beforeEach(resetDb);

  it("a disabled or closed account loses access at once, not when its access token expires", async () => {
    const t = await signup("TENANT");
    expect((await api().get("/auth/me").set(bearer(t.token))).status).toBe(200);
    await prisma.user.update({ where: { id: t.user.id }, data: { isActive: false } });
    expect((await api().get("/auth/me").set(bearer(t.token))).status).toBe(401);
    const o = await signup("OWNER");
    await prisma.user.update({ where: { id: o.user.id }, data: { closedAt: new Date() } });
    expect((await api().get("/leases").set(bearer(o.token))).status).toBe(401);
  });

  it("scopes refresh cookies to the auth routes and clears the old site-wide copy", async () => {
    const t = await signup("TENANT");
    const cookies = ([] as string[]).concat((await api().post("/auth/login").set("x-homeledger-app", "tenant").send({ email: t.email, password: "password123" })).headers["set-cookie"] ?? []);
    expect(cookies.some((c) => /^hl_rt_tenant=[^;]+;.*Path=\/api\/auth/.test(c))).toBe(true);
    expect(cookies.some((c) => /^hl_rt_tenant=;.*Path=\/;/.test(c))).toBe(true);
    const { cookie } = await makeAdmin();
    expect(cookie).toMatch(/Path=\/api\/admin\/auth/);
  });

  it("refuses passwords longer than bcrypt reads (72 bytes)", async () => {
    const res = await api().post("/auth/register").set("x-homeledger-app", "tenant").send({ name: "Long Pass", email: "long@example.com", password: "पासवर्ड".repeat(5), role: "TENANT", acceptTerms: true, acceptPrivacy: true, acceptHomeTrust: true });
    expect(res.status).toBe(400);
  });
});
