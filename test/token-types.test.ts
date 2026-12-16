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
