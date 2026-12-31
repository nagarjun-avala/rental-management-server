import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { api, createProperty, createRentListing, resetDb, signup } from "./helpers";

const auth = (s: { token: string }) => ({ Authorization: `Bearer ${s.token}` });
const TENANT = { "x-homeledger-app": "tenant" };
const daysFromNow = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);

async function setup() {
  const owner = await signup("OWNER");
  const tenant = await signup("TENANT");
  const property = await createProperty(owner.token);
  const listing = await createRentListing(owner.token, property.id);
  return { owner, tenant, property, listing };
}

const messageNotices = (userId: string) => prisma.notification.findMany({ where: { userId, type: "message.new" } });

describe("owner-tenant messages", () => {
  beforeEach(resetDb);

  it("lets a tenant who enquired and the owner message each other, with unread counts and one notice per unread run", async () => {
    const { owner, tenant, listing } = await setup();
    // Not linked yet: nobody to message.
    expect((await api().get("/conversations/contacts").set(auth(tenant))).body.items).toEqual([]);
    expect((await api().post("/conversations").set(auth(tenant)).send({ userId: owner.user.id })).status).toBe(404);

    await api().post(`/listings/${listing.id}/enquiries`).set(auth(tenant)).send({ message: "Is it free?" }).expect(201);
    const contacts = await api().get("/conversations/contacts").set(auth(tenant));
    expect(contacts.body.items).toEqual([
      { userId: owner.user.id, name: owner.user.name, conversationId: null, links: [expect.objectContaining({ kind: "ENQUIRY", label: listing.title })] },
    ]);

    const opened = await api().post("/conversations").set(auth(tenant)).send({ userId: owner.user.id });
    expect(opened.status).toBe(200);
    expect(opened.body).toMatchObject({ other: { id: owner.user.id, active: true }, lastMessage: null, unread: 0, canSend: true });
    const id = opened.body.id as string;
    // Opening again finds the same conversation, from either side.
    expect((await api().post("/conversations").set(auth(owner)).send({ userId: tenant.user.id })).body.id).toBe(id);
    // Empty conversations aren't listed.
    expect((await api().get("/conversations").set(auth(owner))).body.items).toEqual([]);

    expect((await api().post(`/conversations/${id}/messages`).set(auth(tenant)).send({ body: "   " })).status).toBe(400);
    expect((await api().post(`/conversations/${id}/messages`).set(auth(tenant)).send({ body: "x".repeat(2001) })).status).toBe(400);
    const m1 = await api().post(`/conversations/${id}/messages`).set(auth(tenant)).send({ body: " Can I visit on Saturday? " });
    expect(m1.status).toBe(201);
    expect(m1.body).toMatchObject({ body: "Can I visit on Saturday?", fromMe: true });
    await api().post(`/conversations/${id}/messages`).set(auth(tenant)).send({ body: "Any time after 10 works" }).expect(201);

    // One notice for the run of unread messages.
    const notices = await messageNotices(owner.user.id);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ title: `New message from ${tenant.user.name}`, body: "Can I visit on Saturday?", link: `/messages/${id}` });
    expect((await api().get("/conversations/unread").set(auth(owner))).body).toEqual({ count: 2 });
    const list = await api().get("/conversations").set(auth(owner));
    expect(list.body.items).toEqual([
      expect.objectContaining({ id, unread: 2, lastMessage: expect.objectContaining({ body: "Any time after 10 works", fromMe: false }) }),
    ]);

    // Reading clears the count; the next message notifies again.
    const page = await api().get(`/conversations/${id}/messages`).set(auth(owner));
    expect(page.body.items.map((m: { body: string; fromMe: boolean }) => [m.body, m.fromMe])).toEqual([
      ["Can I visit on Saturday?", false],
      ["Any time after 10 works", false],
    ]);
    expect(page.body).toMatchObject({ olderCursor: null, conversation: { unread: 0 } });
    expect((await api().get("/conversations/unread").set(auth(owner))).body).toEqual({ count: 0 });
    await api().post(`/conversations/${id}/messages`).set(auth(owner)).send({ body: "Saturday 11 am is fine" }).expect(201);
    expect(await messageNotices(tenant.user.id)).toHaveLength(1);
    expect((await api().get("/conversations/unread").set(auth(tenant))).body).toEqual({ count: 1 });
    await api().post(`/conversations/${id}/messages`).set(auth(tenant)).send({ body: "See you then" }).expect(201);
    // Replying marks the tenant's side read.
    expect((await api().get("/conversations/unread").set(auth(tenant))).body).toEqual({ count: 0 });
    expect(await messageNotices(owner.user.id)).toHaveLength(2);
  });

  it("keeps conversations private to the two people", async () => {
    const { owner, tenant, listing } = await setup();
    await api().post(`/listings/${listing.id}/enquiries`).set(auth(tenant)).send({ message: "Hi, is this still free?" }).expect(201);
    const id = (await api().post("/conversations").set(auth(tenant)).send({ userId: owner.user.id })).body.id as string;
    await api().post(`/conversations/${id}/messages`).set(auth(tenant)).send({ body: "Hello" }).expect(201);

    const otherTenant = await signup("TENANT");
    const otherOwner = await signup("OWNER");
    for (const s of [otherTenant, otherOwner]) {
      expect((await api().get(`/conversations/${id}`).set(auth(s))).status).toBe(404);
      expect((await api().get(`/conversations/${id}/messages`).set(auth(s))).status).toBe(404);
      expect((await api().post(`/conversations/${id}/messages`).set(auth(s)).send({ body: "hi" })).status).toBe(404);
      expect((await api().get("/conversations").set(auth(s))).body.items).toEqual([]);
    }
    // Strangers can't open a conversation, and a tenant can't message another tenant.
    expect((await api().post("/conversations").set(auth(otherOwner)).send({ userId: tenant.user.id })).status).toBe(404);
    expect((await api().post("/conversations").set(auth(tenant)).send({ userId: otherTenant.user.id })).status).toBe(404);
    expect((await api().post("/conversations").set(auth(tenant)).send({ userId: "nope" })).status).toBe(404);
  });

  it("links through a sent lease but not a draft, and pages older messages", async () => {
    const { owner, tenant, listing } = await setup();
    const lease = await api().post("/leases").set(auth(owner)).send({ listingId: listing.id, tenantEmail: tenant.email, startDate: daysFromNow(10), endDate: daysFromNow(345), rentPaise: 30_000_00, depositPaise: 60_000_00 });
    expect(lease.status).toBe(201);
    expect((await api().post("/conversations").set(auth(owner)).send({ userId: tenant.user.id })).status).toBe(404);
    await api().post(`/leases/${lease.body.id}/send`).set(auth(owner)).expect(200);
    const opened = await api().post("/conversations").set(auth(owner)).send({ userId: tenant.user.id });
    expect(opened.status).toBe(200);
    expect(opened.body.links).toEqual([{ kind: "LEASE", id: lease.body.id, label: expect.any(String) }]);
    const id = opened.body.id as string;

    const base = Date.now() - 3_600_000;
    await prisma.message.createMany({
      data: Array.from({ length: 60 }, (_, i) => ({ conversationId: id, senderId: owner.user.id, body: `m${i}`, createdAt: new Date(base + i * 1000) })),
    });
    await prisma.conversation.update({ where: { id }, data: { lastMessageAt: new Date(base + 59_000) } });
    const first = await api().get(`/conversations/${id}/messages`).set(auth(tenant));
    expect(first.body.items).toHaveLength(50);
    expect(first.body.items[0].body).toBe("m10");
    expect(first.body.items[49].body).toBe("m59");
    const older = await api().get(`/conversations/${id}/messages?before=${first.body.olderCursor}`).set(auth(tenant));
    expect(older.body.items.map((m: { body: string }) => m.body)).toEqual(Array.from({ length: 10 }, (_, i) => `m${i}`));
    expect(older.body.olderCursor).toBeNull();
  });

  it("stops new messages to a closed account and erases the closed account's messages", async () => {
    const { owner, tenant, listing } = await setup();
    await api().post(`/listings/${listing.id}/enquiries`).set(auth(tenant)).send({ message: "Hi, is this still free?" }).expect(201);
    const id = (await api().post("/conversations").set(auth(tenant)).send({ userId: owner.user.id })).body.id as string;
    await api().post(`/conversations/${id}/messages`).set(auth(tenant)).send({ body: "My number is 9845000001" }).expect(201);
    await api().post(`/conversations/${id}/messages`).set(auth(owner)).send({ body: "Thanks" }).expect(201);

    const exported = await api().get("/auth/me/export").set(auth(tenant));
    expect(exported.status).toBe(200);
    expect(JSON.stringify(exported.body)).toContain("My number is 9845000001");

    await api().post("/auth/me/close").set(auth(tenant)).set(TENANT).send({ password: "password123", confirm: "DELETE" }).expect(204);
    const page = await api().get(`/conversations/${id}/messages`).set(auth(owner));
    expect(page.body.items.map((m: { body: string }) => m.body)).toEqual(["[removed: account closed]", "Thanks"]);
    expect(page.body.conversation).toMatchObject({ canSend: false, other: { name: "Deleted user", active: false } });
    expect((await api().post(`/conversations/${id}/messages`).set(auth(owner)).send({ body: "Hello?" })).status).toBe(409);
    expect((await api().get("/conversations/contacts").set(auth(owner))).body.items).toEqual([]);
  });

  it("sends message emails in the optional Messages category", async () => {
    const { owner } = await setup();
    const prefs = await api().get("/notifications/preferences").set(auth(owner));
    expect(prefs.body.categories).toContainEqual(expect.objectContaining({ category: "MESSAGES", essential: false, email: true }));
  });
});
