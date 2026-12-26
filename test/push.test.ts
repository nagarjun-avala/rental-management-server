import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { notify } from "../lib/notify";
import { MAX_DEVICES_PER_USER, sendPushes, setPushTransport, type PushMessage, type PushTicket } from "../lib/push";
import { api, resetDb, signup } from "./helpers";

const tok = (s: string) => `ExponentPushToken[${s.padEnd(22, "x")}]`;

let sent: PushMessage[][] = [];
let answer: (m: PushMessage) => PushTicket = () => ({ status: "ok", id: "t" });

beforeEach(async () => {
  await resetDb();
  sent = [];
  answer = () => ({ status: "ok", id: "t" });
  setPushTransport(async (batch) => {
    sent.push(batch);
    return batch.map(answer);
  });
});
afterEach(() => setPushTransport(undefined));

async function register(token: string, userToken: string, platform = "android") {
  return api().post("/notifications/devices").auth(userToken, { type: "bearer" }).send({ token, platform });
}

async function notifyAndPush(userId: string, link = "/leases/abc") {
  await notify({ userId, type: "lease.sent", title: "New lease to review", body: "Flat 3B", link });
  const n = await prisma.notification.findFirstOrThrow({ where: { userId }, orderBy: { createdAt: "desc" } });
  return { n, accepted: await sendPushes([n.id]) };
}

describe("push notifications", () => {
  it("registers a phone and pushes the account's notifications to it", async () => {
    const t = await signup("TENANT");
    expect((await register(tok("a"), t.token, "ios")).status).toBe(204);
    const { n, accepted } = await notifyAndPush(t.user.id);
    expect(accepted).toBe(1);
    expect(sent.flat()).toEqual([
      expect.objectContaining({ to: tok("a"), title: "New lease to review", body: "Flat 3B", data: { notificationId: n.id, type: "lease.sent", link: "/leases/abc" } }),
    ]);
  });

  it("rejects anything that isn't an Expo push token", async () => {
    const t = await signup("TENANT");
    expect((await register("not-a-token", t.token)).status).toBe(400);
    expect((await register(tok("a"), t.token, "windows")).status).toBe(400);
    expect((await api().post("/notifications/devices").send({ token: tok("a"), platform: "ios" })).status).toBe(401);
  });

  it("moves a token to the account that signed in last, and only that account gets pushes", async () => {
    const a = await signup("TENANT");
    const b = await signup("OWNER");
    await register(tok("shared"), a.token);
    await register(tok("shared"), b.token);
    expect(await prisma.pushDevice.count()).toBe(1);
    expect((await notifyAndPush(a.user.id)).accepted).toBe(0);
    expect((await notifyAndPush(b.user.id)).accepted).toBe(1);
  });

  it("stops pushing after the phone unregisters, and can't remove another account's phone", async () => {
    const a = await signup("TENANT");
    const b = await signup("TENANT");
    await register(tok("a"), a.token);
    const other = await api().delete("/notifications/devices").auth(b.token, { type: "bearer" }).send({ token: tok("a") });
    expect(other.status).toBe(204);
    expect(await prisma.pushDevice.count()).toBe(1);
    const mine = await api().delete("/notifications/devices").auth(a.token, { type: "bearer" }).send({ token: tok("a") });
    expect(mine.status).toBe(204);
    expect((await notifyAndPush(a.user.id)).accepted).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it("drops tokens Expo says are no longer registered", async () => {
    const t = await signup("TENANT");
    await register(tok("old"), t.token);
    await register(tok("new"), t.token);
    answer = (m) => (m.to === tok("old") ? { status: "error", message: "gone", details: { error: "DeviceNotRegistered" } } : { status: "ok", id: "t" });
    expect((await notifyAndPush(t.user.id)).accepted).toBe(1);
    expect((await prisma.pushDevice.findMany()).map((d) => d.token)).toEqual([tok("new")]);
  });

  it("sends nothing to a disabled account and survives a failing push service", async () => {
    const t = await signup("TENANT");
    await register(tok("a"), t.token);
    setPushTransport(async () => {
      throw new Error("down");
    });
    expect((await notifyAndPush(t.user.id)).accepted).toBe(0);
    setPushTransport(async (batch) => {
      sent.push(batch);
      return batch.map(answer);
    });
    await prisma.user.update({ where: { id: t.user.id }, data: { isActive: false } });
    expect((await notifyAndPush(t.user.id)).accepted).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it(`keeps the newest ${MAX_DEVICES_PER_USER} phones per account`, async () => {
    const t = await signup("TENANT");
    for (let i = 0; i <= MAX_DEVICES_PER_USER; i++) {
      await register(tok(`p${i}`), t.token);
      await new Promise((r) => setTimeout(r, 5));
    }
    const left = await prisma.pushDevice.findMany({ where: { userId: t.user.id } });
    expect(left).toHaveLength(MAX_DEVICES_PER_USER);
    expect(left.map((d) => d.token)).not.toContain(tok("p0"));
  });
});
