import { badRequest } from "./errors";
import { storage } from "./storage";

/** Largest file the API accepts per upload kind. They match the sizeBytes caps in contracts/. */
export const PROOF_MAX_BYTES = 5 * 1024 * 1024;
export const BILL_MAX_BYTES = 10 * 1024 * 1024;
export const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
export { KYC_MAX_BYTES } from "../contracts/trust";

/** File types the API accepts from browser uploads, by key extension. */
const TYPES = {
  jpg: { contentType: "image/jpeg", matches: (b: Buffer) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  png: { contentType: "image/png", matches: (b: Buffer) => b.length >= 8 && b.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) },
  webp: { contentType: "image/webp", matches: (b: Buffer) => b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP" },
  pdf: { contentType: "application/pdf", matches: (b: Buffer) => b.length >= 5 && b.toString("latin1", 0, 5) === "%PDF-" },
} as const;
type Ext = keyof typeof TYPES;

const UUID_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|pdf)$/;

/**
 * True only for a key the server itself handed out under `<prefix>/<scope>/`: one more path segment,
 * a random UUID file name and a known extension. A prefix check alone would also accept
 * `<prefix>/<scope>/../other/...` or nested paths.
 */
export function isOwnKey(key: string, prefix: string, scope: string): boolean {
  const base = `${prefix}/${scope}/`;
  return key.startsWith(base) && UUID_FILE.test(key.slice(base.length));
}

const extOf = (key: string): Ext | null => {
  const ext = key.split(".").pop();
  return ext && ext in TYPES ? (ext as Ext) : null;
};

/** The content type that a key's extension stands for. */
export function contentTypeOf(key: string): string {
  return TYPES[extOf(key) ?? "jpg"].contentType;
}

/**
 * Reads an upload for hashing, checking it first:
 * - the stored object is no bigger than `maxBytes` (checked with a HEAD, before downloading it);
 * - its first bytes match the file type its key claims (a ".png" really is a PNG).
 * A file that fails either check is deleted, so it can't be attached later. Returns null when it doesn't exist.
 */
export async function readUpload(key: string, maxBytes: number): Promise<{ file: Buffer; contentType: string } | null> {
  const ext = extOf(key);
  if (!ext) throw badRequest("That file type isn't supported");
  const size = await storage.head(key);
  if (size == null) return null;
  if (size > maxBytes) {
    await storage.remove(key).catch(() => undefined);
    throw badRequest(`The file is too large (max ${Math.round(maxBytes / (1024 * 1024))} MB)`);
  }
  const file = await storage.read(key);
  if (!file) return null;
  if (file.length > maxBytes || !TYPES[ext].matches(file)) {
    await storage.remove(key).catch(() => undefined);
    throw badRequest("The file doesn't look like a valid image or PDF. Upload it again.");
  }
  return { file, contentType: TYPES[ext].contentType };
}

/** Size check for files that aren't read by the server (photos): deletes and refuses an oversize object. */
export async function checkUploadSize(key: string, maxBytes: number): Promise<number | null> {
  const size = await storage.head(key);
  if (size != null && size > maxBytes) {
    await storage.remove(key).catch(() => undefined);
    throw badRequest(`The file is too large (max ${Math.round(maxBytes / (1024 * 1024))} MB)`);
  }
  return size;
}
