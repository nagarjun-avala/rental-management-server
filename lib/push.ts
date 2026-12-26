/**
 * Push notifications to the mobile apps. notify() (lib/notify.ts) calls kickPush() with the new notification ids;
 * a moment later (so a caller's transaction has committed, and rolled-back rows simply aren't found) each one is
 * sent to the recipient's phones (PushDevice rows) through Expo's push service, which forwards to APNs and FCM.
 *
 * Pushes are best effort, like the bell itself: nothing is queued or retried, and a failure only logs. The in-app
 * list stays the record. Tokens Expo reports as DeviceNotRegistered (app removed, notifications off) are deleted.
 * Disabled accounts get no pushes. Every category is pushed: the email switches in Settings are for email only.
 */
import { config } from "../config";
import { logger } from "./logger";
import { prisma } from "./prisma";

export interface PushMessage {
  to: string;
  title: string;
  body?: string;
  data: { notificationId: string; type: string; link: string | null };
  sound: "default";
  channelId: "default";
  priority: "high";
}
/** Expo's answer for one message, in the order sent. */
export type PushTicket = { status: "ok"; id: string } | { status: "error"; message: string; details?: { error?: string } };
export type PushTransport = (messages: PushMessage[]) => Promise<PushTicket[]>;

const expoTransport: PushTransport = async (messages) => {
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
  if (config.EXPO_ACCESS_TOKEN) headers.Authorization = `Bearer ${config.EXPO_ACCESS_TOKEN}`;
  const res = await fetch(config.EXPO_PUSH_URL, { method: "POST", headers, body: JSON.stringify(messages), signal: AbortSignal.timeout(15_000) });
  const body = (await res.json().catch(() => ({}))) as { data?: PushTicket[]; errors?: { message: string }[] };
  if (!res.ok || !Array.isArray(body.data)) throw new Error(`Expo push ${res.status}: ${body.errors?.map((e) => e.message).join("; ") ?? res.statusText}`);
  return body.data;
};

let override: PushTransport | null | undefined;
/** Tests swap the transport; undefined goes back to the configured one, null turns pushes off. */
export function setPushTransport(t: PushTransport | null | undefined) {
  override = t;
}
function transport(): PushTransport | null {
  if (override !== undefined) return override;
  if (config.PUSH_DRIVER === "none" || (config.PUSH_DRIVER === "auto" && config.NODE_ENV === "test")) return null;
  return expoTransport;
}

/** Expo takes up to 100 messages a request. */
const CHUNK = 100;
/** Newest phones kept per account; older registrations are dropped when a new one arrives. */
export const MAX_DEVICES_PER_USER = 10;

/** Sends the notifications (by id) to their recipients' phones. Never throws. Returns how many messages Expo accepted. */
export async function sendPushes(notificationIds: string[]) {
  const send = transport();
  if (!send || !notificationIds.length) return 0;
  try {
    const rows = await prisma.notification.findMany({
      where: { id: { in: notificationIds }, user: { isActive: true, pushDevices: { some: {} } } },
      select: { id: true, type: true, title: true, body: true, link: true, user: { select: { pushDevices: { select: { token: true } } } } },
    });
    const messages: PushMessage[] = rows.flatMap((n) =>
      n.user.pushDevices.map((d) => ({
        to: d.token,
        title: n.title,
        ...(n.body ? { body: n.body.slice(0, 300) } : {}),
        data: { notificationId: n.id, type: n.type, link: n.link },
        sound: "default" as const,
        channelId: "default" as const,
        priority: "high" as const,
      })),
    );
    let ok = 0;
    const gone = new Set<string>();
    for (let i = 0; i < messages.length; i += CHUNK) {
      const batch = messages.slice(i, i + CHUNK);
      try {
        const tickets = await send(batch);
        tickets.forEach((t, k) => {
          if (t.status === "ok") ok++;
          else if (t.details?.error === "DeviceNotRegistered") gone.add(batch[k]!.to);
          else logger.warn({ error: t.details?.error, message: t.message }, "Push not accepted");
        });
      } catch (err) {
        logger.warn({ err, count: batch.length }, "Push send failed");
      }
    }
    if (gone.size) await prisma.pushDevice.deleteMany({ where: { token: { in: [...gone] } } });
    return ok;
  } catch (err) {
    logger.warn({ err }, "Push notifications not sent");
    return 0;
  }
}

/** Sends shortly after the caller's transaction commits. Off in tests (they call sendPushes directly). */
export function kickPush(notificationIds: string[]) {
  if (!notificationIds.length || !transport() || config.NODE_ENV === "test") return;
  setTimeout(() => void sendPushes(notificationIds), 1500).unref();
}
