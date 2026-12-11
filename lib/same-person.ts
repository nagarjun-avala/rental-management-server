import { prisma } from "./prisma";

/**
 * Email is unique per role, so one person can hold an owner account and a tenant account with the same email.
 * Those two accounts must never deal with each other (enquire, lease, then rate each other and build HomeTrust
 * history on both sides): this tells whether two user ids are the same person's accounts.
 */
export async function samePerson(userA: string, userB: string): Promise<boolean> {
  if (userA === userB) return true;
  const rows = await prisma.user.findMany({ where: { id: { in: [userA, userB] } }, select: { email: true } });
  return rows.length === 2 && rows[0].email === rows[1].email;
}

export const OWN_LISTING_MESSAGE = "This is your own listing (your owner account uses the same email). You can't enquire on it or lease it to yourself.";
