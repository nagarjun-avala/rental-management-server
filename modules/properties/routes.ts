import crypto from "node:crypto";
import { Router, type Request } from "express";
import {
  photoReorderSchema,
  photoUploadRequestSchema,
  propertyInputSchema,
  propertyUpdateSchema,
} from "../../contracts";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { storage } from "../../lib/storage";
import { authUser, requireAuth, requireRole } from "../../middleware/auth";
import { propertyDTO } from "./serialize";

export const propertiesRouter = Router();
propertiesRouter.use(requireAuth, requireRole("OWNER"));

const MAX_PHOTOS = 30;

/** Loads a property the caller owns (admins may load any). */
export async function ownedProperty(req: Request, id: string) {
  const me = authUser(req);
  const p = await prisma.property.findFirst({ where: { id, deletedAt: null }, include: { photos: true } });
  if (!p) throw notFound("Property");
  if (p.ownerId !== me.sub && me.role !== "ADMIN") throw forbidden();
  return p;
}

propertiesRouter.get("/", async (req, res) => {
  const me = authUser(req);
  const rows = await prisma.property.findMany({
    where: { ownerId: me.sub, deletedAt: null },
    include: { photos: true },
    orderBy: { createdAt: "desc" },
  });
  res.json({ items: await Promise.all(rows.map(propertyDTO)) });
});

propertiesRouter.post("/", async (req, res) => {
  const me = authUser(req);
  const input = parse(propertyInputSchema, req.body);
  const p = await prisma.property.create({ data: { ...input, ownerId: me.sub }, include: { photos: true } });
  res.status(201).json(await propertyDTO(p));
});

propertiesRouter.get("/:id", async (req, res) => {
  res.json(await propertyDTO(await ownedProperty(req, param(req, "id"))));
});

propertiesRouter.patch("/:id", async (req, res) => {
  const p = await ownedProperty(req, param(req, "id"));
  const input = parse(propertyUpdateSchema, req.body);
  const updated = await prisma.property.update({ where: { id: p.id }, data: input, include: { photos: true } });
  res.json(await propertyDTO(updated));
});

propertiesRouter.delete("/:id", async (req, res) => {
  const p = await ownedProperty(req, param(req, "id"));
  const open = await prisma.lease.count({ where: { propertyId: p.id, status: { in: ["PENDING_TENANT", "ACTIVE", "NOTICE"] } } });
  if (open) throw conflict("This property has an open lease. End it before deleting the property.");
  await prisma.$transaction([
    prisma.listing.updateMany({ where: { propertyId: p.id, status: { in: ["DRAFT", "ACTIVE", "PAUSED"] } }, data: { status: "ARCHIVED" } }),
    prisma.property.update({ where: { id: p.id }, data: { deletedAt: new Date() } }),
  ]);
  res.status(204).end();
});

// ---------- Photos: presigned direct-to-storage upload ----------
// 1. POST upload-url -> { photoId, upload: { url, method, headers } }
// 2. Browser PUTs the file straight to storage
// 3. POST photos/:photoId/confirm -> server checks the object exists, marks READY

propertiesRouter.post("/:id/photos/upload-url", async (req, res) => {
  const p = await ownedProperty(req, param(req, "id"));
  const input = parse(photoUploadRequestSchema, req.body);
  if (p.photos.length >= MAX_PHOTOS) throw badRequest(`A property can have at most ${MAX_PHOTOS} photos`);
  const ext = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }[input.contentType];
  const key = `properties/${p.id}/${crypto.randomUUID()}.${ext}`;
  const photo = await prisma.propertyPhoto.create({
    data: {
      propertyId: p.id,
      storageKey: key,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      sortOrder: p.photos.length,
    },
  });
  const upload = await storage.createUploadUrl(key, input.contentType, input.sizeBytes);
  res.status(201).json({ photoId: photo.id, upload });
});

propertiesRouter.post("/:id/photos/:photoId/confirm", async (req, res) => {
  const p = await ownedProperty(req, param(req, "id"));
  const photo = p.photos.find((ph) => ph.id === param(req, "photoId"));
  if (!photo) throw notFound("Photo");
  const size = await storage.head(photo.storageKey);
  if (size == null) throw badRequest("Upload not found. Upload the file before confirming.");
  await prisma.propertyPhoto.update({ where: { id: photo.id }, data: { status: "READY", sizeBytes: size } });
  const fresh = await prisma.property.findUniqueOrThrow({ where: { id: p.id }, include: { photos: true } });
  res.json(await propertyDTO(fresh));
});

propertiesRouter.put("/:id/photos/order", async (req, res) => {
  const p = await ownedProperty(req, param(req, "id"));
  const { photoIds } = parse(photoReorderSchema, req.body);
  const owned = new Set(p.photos.map((ph) => ph.id));
  if (photoIds.some((pid) => !owned.has(pid))) throw badRequest("Unknown photo id");
  await prisma.$transaction(photoIds.map((pid, i) => prisma.propertyPhoto.update({ where: { id: pid }, data: { sortOrder: i } })));
  const fresh = await prisma.property.findUniqueOrThrow({ where: { id: p.id }, include: { photos: true } });
  res.json(await propertyDTO(fresh));
});

propertiesRouter.delete("/:id/photos/:photoId", async (req, res) => {
  const p = await ownedProperty(req, param(req, "id"));
  const photo = p.photos.find((ph) => ph.id === param(req, "photoId"));
  if (!photo) throw notFound("Photo");
  await prisma.propertyPhoto.delete({ where: { id: photo.id } });
  await storage.remove(photo.storageKey).catch(() => undefined);
  res.status(204).end();
});
