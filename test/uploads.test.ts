import { describe, expect, it } from "vitest";
import { isOwnKey, readUpload } from "../lib/uploads";
import { storage } from "../lib/storage";

const id = "3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

describe("upload keys", () => {
  it("accepts only server-made keys directly under the scope", () => {
    expect(isOwnKey(`bills/lease1/${id}.jpg`, "bills", "lease1")).toBe(true);
    expect(isOwnKey(`bills/lease1/../lease2/${id}.jpg`, "bills", "lease1")).toBe(false);
    expect(isOwnKey(`bills/lease1/x/${id}.jpg`, "bills", "lease1")).toBe(false);
    expect(isOwnKey(`bills/lease1/${id}.svg`, "bills", "lease1")).toBe(false);
    expect(isOwnKey(`bills/lease10/${id}.jpg`, "bills", "lease1")).toBe(false);
  });
});

describe("reading uploads", () => {
  it("returns a file whose bytes match its extension", async () => {
    const key = `bills/test/${crypto.randomUUID()}.pdf`;
    await storage.write(key, Buffer.from("%PDF-1.7 test"), "application/pdf");
    const r = await readUpload(key, 1024);
    expect(r?.contentType).toBe("application/pdf");
  });

  it("refuses and deletes a file whose bytes don't match", async () => {
    const key = `bills/test/${crypto.randomUUID()}.png`;
    await storage.write(key, Buffer.from("<html>not an image</html>"), "image/png");
    await expect(readUpload(key, 1024)).rejects.toMatchObject({ status: 400 });
    expect(await storage.head(key)).toBeNull();
  });

  it("refuses and deletes a file over the size cap before reading it", async () => {
    const key = `bills/test/${crypto.randomUUID()}.jpg`;
    await storage.write(key, Buffer.concat([Buffer.from("ffd8ffe0", "hex"), Buffer.alloc(2048)]), "image/jpeg");
    await expect(readUpload(key, 1024)).rejects.toMatchObject({ status: 400 });
    expect(await storage.head(key)).toBeNull();
  });

  it("returns null when the file doesn't exist", async () => {
    expect(await readUpload(`bills/test/${crypto.randomUUID()}.jpg`, 1024)).toBeNull();
  });
});
