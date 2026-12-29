/**
 * Direct messages between an owner and a tenant (outside repair tickets). One conversation per owner+tenant pair.
 * Either side can start it once they are linked: by a lease (sent to the tenant, or later), or by the tenant's
 * enquiry on one of the owner's listings. Text only.
 */
import { z } from "zod";

export const MESSAGE_MAX_LENGTH = 2000;

/** How the two people know each other, shown under the other person's name. */
export interface ConversationLinkDTO {
  kind: "LEASE" | "ENQUIRY";
  /** Lease id or enquiry id. */
  id: string;
  /** Property or listing title. */
  label: string;
}

export interface ConversationPersonDTO {
  id: string;
  name: string;
  /** False once that account is closed or disabled: no new messages either way. */
  active: boolean;
}

export interface ConversationDTO {
  id: string;
  other: ConversationPersonDTO;
  links: ConversationLinkDTO[];
  lastMessage: { body: string; fromMe: boolean; createdAt: string } | null;
  unread: number;
  /** False when a message can't be sent (the other account is closed or disabled). */
  canSend: boolean;
}

export interface MessageDTO {
  id: string;
  body: string;
  fromMe: boolean;
  createdAt: string;
}

/** GET /conversations/:id/messages: newest page first in time order (oldest to newest); `before` loads older ones. */
export interface MessagePageDTO {
  conversation: ConversationDTO;
  items: MessageDTO[];
  /** Pass as ?before= to load older messages; null when there are none. */
  olderCursor: string | null;
}

/** GET /conversations/contacts: people I can message, with the conversation id if one exists. */
export interface MessageContactDTO {
  userId: string;
  name: string;
  links: ConversationLinkDTO[];
  conversationId: string | null;
}

/** POST /conversations: open (or find) the conversation with this person. */
export const conversationOpenSchema = z.object({ userId: z.string().min(1).max(64) });
export type ConversationOpenInput = z.infer<typeof conversationOpenSchema>;

/** POST /conversations/:id/messages */
export const messageSendSchema = z.object({
  body: z.string().trim().min(1, "Write a message").max(MESSAGE_MAX_LENGTH, `Keep it under ${MESSAGE_MAX_LENGTH} characters`),
});
export type MessageSendInput = z.infer<typeof messageSendSchema>;
