import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { currentStep, totpAt } from "../lib/totp";
import { api, makeAdmin, resetDb } from "./helpers";

const ADMIN = { "x-homeledger-app": "admin" };

beforeEach(async () => {
  await resetDb();
});

/** Turns on 2FA for a signed-in admin and returns its recovery codes. */
async function enable2fa(token: string) {
  const setup = await api().post("/admin/auth/2fa/setup").set(ADMIN).auth(token, { type: "bearer" });
  const on = await api().post("/admin/auth/2fa/enable").set(ADMIN).auth(token, { type: "bearer" }).send({ code: totpAt(setup.body.secret, currentStep()) });
  expect(on.status).toBe(200);
  return { codes: on.body.codes as string[] };
}

describe("super admin team actions need the password again", () => {
  it("refuses a missing or wrong password and changes nothing", async () => {
    const boss = await makeAdmin("SUPER_ADMIN");
    const other = await makeAdmin("SUPPORT");
    const patch = (body: object) => api().patch(`/admin/team/${other.admin.id}`).auth(boss.token, { type: "bearer" }).send(body);
    expect((await patch({ role: "FINANCE" })).status).toBe(400);
    const wrong = await patch({ role: "FINANCE", currentPassword: "not-my-password" });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.details.fieldErrors.currentPassword).toBeTruthy();
    const add = await api().post("/admin/team").auth(boss.token, { type: "bearer" }).send({ name: "Neha Joshi", email: "neha2@x.com", role: "SUPPORT", password: "a-long-password-1" });
    expect(add.status).toBe(400);
    expect((await prisma.admin.findUniqueOrThrow({ where: { id: other.admin.id } })).role).toBe("SUPPORT");
    expect(await prisma.admin.findUnique({ where: { email: "neha2@x.com" } })).toBeNull();
    expect((await patch({ role: "FINANCE", currentPassword: "password123" })).status).toBe(200);
  });

  it("also needs a 2FA code when the acting super admin has 2FA on", async () => {
    const boss = await makeAdmin("SUPER_ADMIN");
    const other = await makeAdmin("SUPPORT");
    const { codes } = await enable2fa(boss.token);
    const tp = (body: object) => api().post(`/admin/team/${other.admin.id}/temporary-password`).auth(boss.token, { type: "bearer" }).send(body);
    const noCode = await tp({ currentPassword: "password123" });
    expect(noCode.status).toBe(400);
    expect(noCode.body.error.code).toBe("STEP_UP_CODE_REQUIRED");
    expect((await tp({ currentPassword: "password123", code: "000000" })).status).toBe(400);
    expect((await tp({ currentPassword: "password123", code: codes[0] })).status).toBe(200);
  });
});
