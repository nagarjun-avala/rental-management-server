import fs from "node:fs/promises";
import path from "node:path";
import express, { Router } from "express";
import { config } from "../../config";
import { localPath, signLocal } from "../../lib/storage";

/** Local-disk stand-in for S3 presigned URLs. Only mounted when STORAGE_DRIVER=local. */
export const uploadsRouter = Router();

const TYPES: Record<string, string> = { ".jpg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".pdf": "application/pdf", ".csv": "text/csv" };

function keyOf(raw: unknown): string {
  return Array.isArray(raw) ? raw.join("/") : String(raw);
}

uploadsRouter.put("/*key", express.raw({ type: () => true, limit: "10mb" }), async (req, res) => {
  const key = keyOf(req.params.key);
  const exp = Number(req.query.exp);
  const sig = String(req.query.sig ?? "");
  if (!exp || exp < Date.now() / 1000 || sig !== signLocal("PUT", key, exp)) {
    res.status(403).json({ error: { code: "FORBIDDEN", message: "Invalid or expired upload URL" } });
    return;
  }
  const file = localPath(key);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, req.body as Buffer);
  res.status(200).end();
});

uploadsRouter.get("/*key", async (req, res) => {
  const key = keyOf(req.params.key);
  try {
    const data = await fs.readFile(localPath(key));
    res.setHeader("Content-Type", TYPES[path.extname(key)] ?? "application/octet-stream");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.send(data);
  } catch {
    res.status(404).end();
  }
});

export const localUploadsEnabled = config.STORAGE_DRIVER === "local";
