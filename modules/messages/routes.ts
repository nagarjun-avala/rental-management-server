/**
 * Direct messages between an owner and a tenant (contracts/messages.ts). One conversation per pair. A person can
 * message someone they are linked to by a lease (sent to the tenant, or later) or by an enquiry on the owner's
 * listing. Text only. The recipient is notified once per unread run: the first message after they last read the
 * conversation notifies them (bell, push, and an email in the optional MESSAGES category); later ones wait until
 * they read it.
 */
import { Router, type Request } from "express";
import {
  conversationOpenSchema,
  messageSendSchema,
  type ConversationDTO,
  type ConversationLinkDTO,
  type MessageContactDTO,
  type MessageDTO,
  type MessagePageDTO,
} from "../../contracts";
import { conflict, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { notify } from "../../lib/notify";
import { prisma } from "../../lib/prisma";
import { limiter } from "../../lib/rate-limit";
import { authUser, requireAuth, requireRole } from "../../middleware/auth";

export const conversationsRouter = Router();
conversationsRouter.use(requireAuth, requireRole("OWNER", "TENANT"));

const PAGE = 50;
/** Leases the tenant has seen: a draft is still the owner's alone. */
const LINKING_LEASE = { not: "DRAFT" } as const;

/** Messages sent per user. Generous for a chat, tight enough to stop a script flooding someone. */
const sendLimiter = limiter("message-send", {
  windowMs: 60_000,
  limit: 30,
  message: "You're sending messages too fast. Wait a minute and try again.",
  keyGenerator: (req) => `u:${req.auth?.sub ?? "anon"}`,
});

type Me = { id: string; role: "OWNER" | "TENANT" };
const meOf = (req: Request): Me => {
  const a = authUser(req);
  return { id: a.sub, role: a.role as Me["role"] };
};

const personSelect = { id: true, name: true, isActive: true, closedAt: true } as const;
const isActive = (u: { isActive: boolean; closedAt: Date | null }) => u.isActive && !u.closedAt;

/** Leases and enquiries linking each owner+tenant pair, keyed "ownerId:tenantId". */
async function linksFor(where: { ownerId?: string; tenantId?: string }) {
  const [leases, enquiries] = await Promise.all([
    prisma.lease.findMany({
      where: { ...where, status: LINKING_LEASE },
      select: { id: true, ownerId: true, tenantId: true, property: { select: { title: true } } },
      orderBy: { createdAt: "desc" },
    }),
    prisma.enquiry.findMany({
      where: {
        ...(where.tenantId ? { fromUserId: where.tenantId } : {}),
        ...(where.ownerId ? { listing: { property: { ownerId: where.ownerId } } } : {}),
      },
      select: { id: true, fromUserId: true, listing: { select: { title: true, property: { select: { ownerId: true } } } } },
      orderBy: { createdAt: "desc" },
    }),
  ]);
  const map = new Map<string, ConversationLinkDTO[]>();
  const add = (key: string, link: ConversationLinkDTO) => {
    const list = map.get(key) ?? [];
    if (!list.some((l) => l.label === link.label)) list.push(link);
    map.set(key, list);
  };
  for (const l of leases) add(`${l.ownerId}:${l.tenantId}`, { kind: "LEASE", id: l.id, label: l.property.title });
  for (const e of enquiries) add(`${e.listing.property.ownerId}:${e.fromUserId}`, { kind: "ENQUIRY", id: e.id, label: e.listing.title });
  return map;
}

const convInclude = {
  owner: { select: personSelect },
  tenant: { select: personSelect },
  messages: { orderBy: { createdAt: "desc" }, take: 1, select: { body: true, senderId: true, createdAt: true } },
} as const;

type ConvRow = {
  id: string;
  ownerId: string;
  tenantId: string;
  ownerReadAt: Date | null;
  tenantReadAt: Date | null;
  owner: { id: string; name: string; isActive: boolean; closedAt: Date | null };
  tenant: { id: string; name: string; isActive: boolean; closedAt: Date | null };
  messages: { body: string; senderId: string; createdAt: Date }[];
};

async function unreadCounts(me: Me, rows: ConvRow[]) {
  const out = new Map<string, number>();
  await Promise.all(
    rows.map(async (c) => {
      const readAt = me.role === "OWNER" ? c.ownerReadAt : c.tenantReadAt;
      const n = await prisma.message.count({
        where: { conversationId: c.id, senderId: { not: me.id }, ...(readAt ? { createdAt: { gt: readAt } } : {}) },
      });
      out.set(c.id, n);
    }),
  );
  return out;
}

function conversationDTO(me: Me, c: ConvRow, links: ConversationLinkDTO[], unread: number): ConversationDTO {
  const other = me.role === "OWNER" ? c.tenant : c.owner;
  const last = c.messages[0];
  const active = isActive(other);
  return {
    id: c.id,
    other: { id: other.id, name: other.name, active },
    links,
    lastMessage: last ? { body: last.body, fromMe: last.senderId === me.id, createdAt: last.createdAt.toISOString() } : null,
    unread,
    canSend: active,
  };
}

const messageDTO = (me: Me, m: { id: string; body: string; senderId: string; createdAt: Date }): MessageDTO => ({
  id: m.id,
  body: m.body,
  fromMe: m.senderId === me.id,
  createdAt: m.createdAt.toISOString(),
});

const mineWhere = (me: Me) => (me.role === "OWNER" ? { ownerId: me.id } : { tenantId: me.id });

async function myConversation(req: Request) {
  const me = meOf(req);
  const c = await prisma.conversation.findUnique({ where: { id: param(req, "id") }, include: convInclude });
  if (!c || (me.role === "OWNER" ? c.ownerId : c.tenantId) !== me.id) throw notFound("Conversation");
  return { me, c };
}

async function oneDTO(me: Me, c: ConvRow) {
  const links = await linksFor({ ownerId: c.ownerId, tenantId: c.tenantId });
  const unread = (await unreadCounts(me, [c])).get(c.id) ?? 0;
  return conversationDTO(me, c, links.get(`${c.ownerId}:${c.tenantId}`) ?? [], unread);
}

/** My conversations that have messages, latest first. */
conversationsRouter.get("/", async (req, res) => {
  const me = meOf(req);
  const rows = await prisma.conversation.findMany({
    where: { ...mineWhere(me), lastMessageAt: { not: null } },
    include: convInclude,
    orderBy: { lastMessageAt: "desc" },
    take: 200,
  });
  const [links, unread] = await Promise.all([linksFor(mineWhere(me)), unreadCounts(me, rows)]);
  res.json({ items: rows.map((c) => conversationDTO(me, c, links.get(`${c.ownerId}:${c.tenantId}`) ?? [], unread.get(c.id) ?? 0)) });
});

/** Unread messages across all my conversations (the nav badge). */
conversationsRouter.get("/unread", async (req, res) => {
  const me = meOf(req);
  const rows = await prisma.conversation.findMany({
    where: { ...mineWhere(me), lastMessageAt: { not: null } },
    select: { id: true, ownerReadAt: true, tenantReadAt: true },
  });
  let count = 0;
  for (const c of rows) {
    const readAt = me.role === "OWNER" ? c.ownerReadAt : c.tenantReadAt;
    count += await prisma.message.count({ where: { conversationId: c.id, senderId: { not: me.id }, ...(readAt ? { createdAt: { gt: readAt } } : {}) } });
  }
  res.json({ count });
});

/** People I can message: everyone linked to me by a lease or enquiry, with their active accounts only. */
conversationsRouter.get("/contacts", async (req, res) => {
  const me = meOf(req);
  const links = await linksFor(mineWhere(me));
  const otherIds = [...links.keys()].map((k) => (me.role === "OWNER" ? k.split(":")[1]! : k.split(":")[0]!));
  const [people, convs] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: otherIds }, isActive: true, closedAt: null }, select: { id: true, name: true } }),
    prisma.conversation.findMany({ where: mineWhere(me), select: { id: true, ownerId: true, tenantId: true } }),
  ]);
  const byId = new Map(people.map((p) => [p.id, p]));
  const items: MessageContactDTO[] = [];
  for (const [key, l] of links) {
    const [ownerId, tenantId] = key.split(":") as [string, string];
    const otherId = me.role === "OWNER" ? tenantId : ownerId;
    const p = byId.get(otherId);
    if (!p) continue;
    const conv = convs.find((c) => c.ownerId === ownerId && c.tenantId === tenantId);
    items.push({ userId: p.id, name: p.name, links: l, conversationId: conv?.id ?? null });
  }
  items.sort((a, b) => a.name.localeCompare(b.name));
  res.json({ items });
});

/** Open the conversation with someone I'm linked to (creates it the first time; no message is sent). */
conversationsRouter.post("/", async (req, res) => {
  const me = meOf(req);
  const { userId } = parse(conversationOpenSchema, req.body);
  const other = await prisma.user.findUnique({ where: { id: userId }, select: { ...personSelect, role: true } });
  const ownerId = me.role === "OWNER" ? me.id : userId;
  const tenantId = me.role === "OWNER" ? userId : me.id;
  const expected = me.role === "OWNER" ? "TENANT" : "OWNER";
  const links = other && other.role === expected ? (await linksFor({ ownerId, tenantId })).get(`${ownerId}:${tenantId}`) : undefined;
  // Same answer for "no such user" and "not linked to you", so ids can't be probed.
  if (!other || !links?.length) throw notFound("Person");
  let c = await prisma.conversation.findUnique({ where: { ownerId_tenantId: { ownerId, tenantId } }, include: convInclude });
  if (!c) {
    if (!isActive(other)) throw conflict("This account is closed, so it can't get messages");
    c = await prisma.conversation.upsert({
      where: { ownerId_tenantId: { ownerId, tenantId } },
      create: { ownerId, tenantId },
      update: {},
      include: convInclude,
    });
  }
  res.status(200).json(await oneDTO(me, c));
});

conversationsRouter.get("/:id", async (req, res) => {
  const { me, c } = await myConversation(req);
  res.json(await oneDTO(me, c));
});

/** A page of messages, oldest to newest. Reading the latest page marks the conversation read. */
conversationsRouter.get("/:id/messages", async (req, res) => {
  const { me, c } = await myConversation(req);
  const before = typeof req.query.before === "string" ? req.query.before : null;
  let cursorAt: Date | null = null;
  if (before) {
    const m = await prisma.message.findFirst({ where: { id: before, conversationId: c.id }, select: { createdAt: true } });
    if (!m) throw notFound("Message");
    cursorAt = m.createdAt;
  }
  const rows = await prisma.message.findMany({
    where: { conversationId: c.id, ...(cursorAt ? { createdAt: { lt: cursorAt } } : {}) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: PAGE + 1,
    select: { id: true, body: true, senderId: true, createdAt: true },
  });
  const more = rows.length > PAGE;
  const page = rows.slice(0, PAGE).reverse();
  if (!before) await markRead(me, c.id);
  const fresh = !before ? { ...c, ownerReadAt: me.role === "OWNER" ? new Date() : c.ownerReadAt, tenantReadAt: me.role === "TENANT" ? new Date() : c.tenantReadAt } : c;
  const body: MessagePageDTO = {
    conversation: await oneDTO(me, fresh),
    items: page.map((m) => messageDTO(me, m)),
    olderCursor: more ? page[0]!.id : null,
  };
  res.json(body);
});

async function markRead(me: Me, id: string) {
  await prisma.conversation.update({ where: { id }, data: me.role === "OWNER" ? { ownerReadAt: new Date() } : { tenantReadAt: new Date() } });
}

conversationsRouter.post("/:id/read", async (req, res) => {
  const { me, c } = await myConversation(req);
  await markRead(me, c.id);
  res.status(204).end();
});

conversationsRouter.post("/:id/messages", sendLimiter, async (req, res) => {
  const { me, c } = await myConversation(req);
  const { body } = parse(messageSendSchema, req.body);
  const other = me.role === "OWNER" ? c.tenant : c.owner;
  if (!isActive(other)) throw conflict("This account is closed, so it can't get messages");
  const otherReadAt = me.role === "OWNER" ? c.tenantReadAt : c.ownerReadAt;
  const now = new Date();
  // Notify only if the recipient had read everything before this (one notification per unread run).
  const theyHadUnread = await prisma.message.count({
    where: { conversationId: c.id, senderId: me.id, ...(otherReadAt ? { createdAt: { gt: otherReadAt } } : {}) },
  });
  const msg = await prisma.$transaction(async (tx) => {
    const m = await tx.message.create({ data: { conversationId: c.id, senderId: me.id, body }, select: { id: true, body: true, senderId: true, createdAt: true } });
    // Sending means I've read the conversation too.
    await tx.conversation.update({
      where: { id: c.id },
      data: { lastMessageAt: m.createdAt, ...(me.role === "OWNER" ? { ownerReadAt: now } : { tenantReadAt: now }) },
    });
    return m;
  });
  if (!theyHadUnread) {
    const sender = me.role === "OWNER" ? c.owner : c.tenant;
    await notify({
      userId: other.id,
      type: "message.new",
      title: `New message from ${sender.name}`,
      body: body.length > 140 ? `${body.slice(0, 139)}…` : body,
      link: `/messages/${c.id}`,
    });
  }
  res.status(201).json(messageDTO(me, msg));
});
