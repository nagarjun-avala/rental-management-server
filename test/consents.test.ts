import { beforeEach, describe, expect, it } from "vitest";
import { CONSENT_VERSIONS, SCORE_SHARE_CONSENT_VERSION } from "../contracts";
import { prisma } from "../lib/prisma";
import { api, CONSENTS, createProperty, createRentListing, resetDb, signup } from "./helpers";

const TENANT = { "x-homeledger-app": "tenant" };
const auth = (s: { token: string }) => ({ Authorization: `Bearer ${s.token}` });
const body = (over: Record<string, unknown> = {}) => ({ name: "Meera", email: "meera@example.com", password: "password123", role: "TENANT", ...CONSENTS, ...over });

describe("sign-up consents and the consent log", () => {
  beforeEach(resetDb);

  it("needs each of the three consents ticked separately", async () => {
    for (const missing of ["acceptTerms", "acceptPrivacy", "acceptHomeTrust"]) {
      const res = await api().post("/auth/register").set(TENANT).send(body({ [missing]: undefined }));
      expect(res.status).toBe(400);
      expect(Object.keys(res.body.error.details.fieldErrors)).toEqual([missing]);
    }
    // Only a real `true` counts: not "true", not 1, not false.
    for (const v of ["true", 1, false]) {
      expect((await api().post("/auth/register").set(TENANT).send(body({ acceptPrivacy: v }))).status).toBe(400);
    }
    expect(await prisma.user.count()).toBe(0);
  });

  it("logs each consent with the text version, app, IP and browser", async () => {
    const res = await api().post("/auth/register").set(TENANT).set("User-Agent", "TestBrowser/1.0").send(body());
    expect(res.status).toBe(201);
    const rows = await prisma.consentRecord.findMany({ where: { userId: res.body.user.id } });
    expect(Object.fromEntries(rows.map((r) => [r.purpose, r.version]))).toEqual(CONSENT_VERSIONS);
    for (const r of rows) {
      expect(r).toMatchObject({ app: "tenant", userAgent: "TestBrowser/1.0", withdrawnAt: null });
      expect(r.ip).toBeTruthy();
    }
    const status = await api().get("/auth/consents").set(auth({ token: res.body.accessToken }));
    expect(status.status).toBe(200);
    expect(status.body.missing).toEqual([]);
    expect(status.body.records).toHaveLength(3);
    expect(status.body.current).toEqual(CONSENT_VERSIONS);
  });

  it("asks accounts with no consent, or consent to an older text, to consent again", async () => {
    const t = await signup("TENANT");
    // An account made before the consent log (or by a seed script) has no rows.
    await prisma.$executeRawUnsafe(`ALTER TABLE "consent_records" DISABLE TRIGGER "consent_records_guard"`);
    await prisma.consentRecord.deleteMany({ where: { userId: t.user.id } });
    await prisma.$executeRawUnsafe(`ALTER TABLE "consent_records" ENABLE TRIGGER "consent_records_guard"`);
    let s = await api().get("/auth/consents").set(auth(t));
    expect(s.body.missing).toEqual(["TERMS", "PRIVACY", "HOMETRUST"]);

    // Consent to an older version of the terms only.
    await prisma.consentRecord.create({ data: { userId: t.user.id, purpose: "TERMS", version: "2020-01-01", app: "tenant" } });
    s = await api().get("/auth/consents").set(auth(t));
    expect(s.body.missing).toEqual(["TERMS", "PRIVACY", "HOMETRUST"]);

    const given = await api().post("/auth/consents").set(auth(t)).set(TENANT).send({ purposes: ["TERMS", "PRIVACY", "HOMETRUST"] });
    expect(given.status).toBe(201);
    expect(given.body.missing).toEqual([]);
    expect(given.body.records).toHaveLength(4);

    expect((await api().post("/auth/consents").set(auth(t)).send({ purposes: ["MARKETING"] })).status).toBe(400);
    expect((await api().post("/auth/consents").set(auth(t)).send({ purposes: [] })).status).toBe(400);
  });

  it("keeps the log append-only in the database: only a one-time withdrawal and blanking IP/browser are allowed", async () => {
    const t = await signup("TENANT");
    const row = await prisma.consentRecord.findFirstOrThrow({ where: { userId: t.user.id, purpose: "HOMETRUST" } });
    await expect(prisma.consentRecord.update({ where: { id: row.id }, data: { version: "other" } })).rejects.toThrow(/append-only/);
    await expect(prisma.consentRecord.update({ where: { id: row.id }, data: { givenAt: new Date(0) } })).rejects.toThrow(/append-only/);
    await expect(prisma.consentRecord.delete({ where: { id: row.id } })).rejects.toThrow(/append-only/);
    await expect(prisma.consentRecord.update({ where: { id: row.id }, data: { ip: "10.0.0.1" } })).rejects.toThrow(/append-only/);

    await prisma.consentRecord.update({ where: { id: row.id }, data: { withdrawnAt: new Date(), ip: null, userAgent: null } });
    await expect(prisma.consentRecord.update({ where: { id: row.id }, data: { withdrawnAt: new Date(Date.now() + 1000) } })).rejects.toThrow(/append-only/);
    await expect(prisma.consentRecord.update({ where: { id: row.id }, data: { withdrawnAt: null } })).rejects.toThrow(/append-only/);

    const s = await api().get("/auth/consents").set(auth(t));
    expect(s.body.missing).toEqual(["HOMETRUST"]);
  });

  it("stores the score-sharing text version on each share, and only when the tenant ticks it", async () => {
    const owner = await signup("OWNER");
    const tenant = await signup("TENANT");
    const prop = await createProperty(owner.token);
    const listing = await createRentListing(owner.token, prop.id, { minTenantScore: 600 });

    const e = await api().post(`/listings/${listing.id}/enquiries`).set(auth(tenant)).send({ message: "Hello, interested in this home" });
    expect(e.status).toBe(201);
    expect(e.body.scoreShared).toBe(false);
    expect(await prisma.scoreShare.count()).toBe(0);

    await api().post(`/enquiries/${e.body.id}/share-score`).set(auth(tenant)).expect(200);
    expect((await prisma.scoreShare.findFirstOrThrow()).consentVersion).toBe(SCORE_SHARE_CONSENT_VERSION);
  });
});
