import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { GetObjectCommand, PutObjectCommand, DeleteObjectCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { config } from "../config";

export interface UploadTarget {
  url: string;
  method: "PUT";
  headers: Record<string, string>;
  expiresInSeconds: number;
}

export interface Storage {
  createUploadUrl(key: string, contentType: string, sizeBytes: number): Promise<UploadTarget>;
  publicUrl(key: string): Promise<string>;
  /** Short-lived link for private files (repair bills, inspection and ticket photos): always presigned on S3. */
  privateUrl(key: string, ttlSeconds?: number): Promise<string>;
  /** Returns size in bytes, or null if the object does not exist. */
  head(key: string): Promise<number | null>;
  remove(key: string): Promise<void>;
  /** Reads a whole object (small files only, e.g. a repair bill to hash). Null if it doesn't exist. */
  read(key: string): Promise<Buffer | null>;
  /** Writes a file the server made itself (agreement PDFs, report CSVs). */
  write(key: string, body: Buffer, contentType: string): Promise<void>;
}

const UPLOAD_TTL = 600;

/** Keys under these prefixes are public (property photos). Every other key is private. */
export const PUBLIC_PREFIXES = ["properties/"] as const;
export const isPublicKey = (key: string) => PUBLIC_PREFIXES.some((p) => key.startsWith(p));

/** Public files live in S3_PUBLIC_BUCKET when it is set; private files always live in S3_BUCKET. */
export const bucketFor = (key: string) => (config.S3_PUBLIC_BUCKET && isPublicKey(key) ? config.S3_PUBLIC_BUCKET : config.S3_BUCKET);

// ---------- S3-compatible (AWS S3, MinIO, Cloudflare R2) ----------
class S3Storage implements Storage {
  private client = new S3Client({
    region: config.S3_REGION,
    endpoint: config.S3_ENDPOINT,
    forcePathStyle: config.S3_FORCE_PATH_STYLE,
    credentials:
      config.S3_ACCESS_KEY_ID && config.S3_SECRET_ACCESS_KEY
        ? { accessKeyId: config.S3_ACCESS_KEY_ID, secretAccessKey: config.S3_SECRET_ACCESS_KEY }
        : undefined,
  });

  async createUploadUrl(key: string, contentType: string, sizeBytes: number): Promise<UploadTarget> {
    const cmd = new PutObjectCommand({ Bucket: bucketFor(key), Key: key, ContentType: contentType, ContentLength: sizeBytes });
    const url = await getSignedUrl(this.client, cmd, { expiresIn: UPLOAD_TTL });
    return { url, method: "PUT", headers: { "Content-Type": contentType }, expiresInSeconds: UPLOAD_TTL };
  }

  async publicUrl(key: string): Promise<string> {
    // Only a public key (property photo) gets a permanent URL; anything else is presigned, whatever the caller asked.
    if (config.S3_PUBLIC_BASE_URL && isPublicKey(key)) return `${config.S3_PUBLIC_BASE_URL.replace(/\/$/, "")}/${key}`;
    return this.privateUrl(key, 3600);
  }

  async privateUrl(key: string, ttlSeconds = 3600): Promise<string> {
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: bucketFor(key), Key: key }), { expiresIn: ttlSeconds });
  }

  async head(key: string): Promise<number | null> {
    try {
      const r = await this.client.send(new HeadObjectCommand({ Bucket: bucketFor(key), Key: key }));
      return r.ContentLength ?? 0;
    } catch {
      return null;
    }
  }

  async remove(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: bucketFor(key), Key: key }));
  }

  async read(key: string): Promise<Buffer | null> {
    try {
      const r = await this.client.send(new GetObjectCommand({ Bucket: bucketFor(key), Key: key }));
      if (!r.Body) return null;
      return Buffer.from(await r.Body.transformToByteArray());
    } catch {
      return null;
    }
  }

  async write(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: bucketFor(key), Key: key, Body: body, ContentType: contentType }));
  }
}

// ---------- Local disk (development only) ----------
// Mimics presigned URLs: PUT/GET /uploads/<key>?exp=..&sig=.. served by the uploads router.
export function signLocal(method: string, key: string, exp: number): string {
  return crypto.createHmac("sha256", config.LINK_SIGNING_KEY ?? config.JWT_ACCESS_SECRET).update(`${method}:${key}:${exp}`).digest("base64url");
}

export function localPath(key: string): string {
  const root = path.resolve(config.LOCAL_UPLOAD_DIR);
  const p = path.resolve(root, key);
  if (!p.startsWith(root + path.sep)) throw new Error("Bad key");
  return p;
}

class LocalStorage implements Storage {
  private signed(method: string, key: string, ttl: number) {
    const exp = Math.floor(Date.now() / 1000) + ttl;
    return `${config.PUBLIC_API_URL}/uploads/${key}?exp=${exp}&sig=${signLocal(method, key, exp)}`;
  }
  async createUploadUrl(key: string, contentType: string): Promise<UploadTarget> {
    return { url: this.signed("PUT", key, UPLOAD_TTL), method: "PUT", headers: { "Content-Type": contentType }, expiresInSeconds: UPLOAD_TTL };
  }
  async publicUrl(key: string): Promise<string> {
    return `${config.PUBLIC_API_URL}/uploads/${key}`;
  }
  async privateUrl(key: string, _ttlSeconds?: number): Promise<string> {
    return this.publicUrl(key);
  }
  async head(key: string): Promise<number | null> {
    try {
      return (await fs.stat(localPath(key))).size;
    } catch {
      return null;
    }
  }
  async remove(key: string): Promise<void> {
    await fs.rm(localPath(key), { force: true });
  }
  async read(key: string): Promise<Buffer | null> {
    try {
      return await fs.readFile(localPath(key));
    } catch {
      return null;
    }
  }
  async write(key: string, body: Buffer): Promise<void> {
    const p = localPath(key);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, body);
  }
}

export const storage: Storage = config.STORAGE_DRIVER === "s3" ? new S3Storage() : new LocalStorage();
