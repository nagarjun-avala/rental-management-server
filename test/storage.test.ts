import { afterEach, describe, expect, it, vi } from "vitest";

/** Loads lib/storage with the S3 driver and the given env (presigning is local: no network needed). */
async function s3Storage(env: Record<string, string>) {
  vi.resetModules();
  Object.assign(process.env, { STORAGE_DRIVER: "s3", S3_BUCKET: "private-bkt", S3_REGION: "auto", S3_ENDPOINT: "https://acct.r2.example.com", S3_FORCE_PATH_STYLE: "true", S3_ACCESS_KEY_ID: "id", S3_SECRET_ACCESS_KEY: "secret", ...env });
  return import("../lib/storage");
}

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
  vi.resetModules();
});

describe("storage buckets", () => {
  it("serves only property photos from the public URL, and keeps them in the public bucket", async () => {
    const { storage, bucketFor } = await s3Storage({ S3_PUBLIC_BUCKET: "public-bkt", S3_PUBLIC_BASE_URL: "https://img.example.com/" });
    expect(bucketFor("properties/p1/a.jpg")).toBe("public-bkt");
    expect(await storage.publicUrl("properties/p1/a.jpg")).toBe("https://img.example.com/properties/p1/a.jpg");
    for (const key of ["kyc/u1/a.pdf", "proofs/l1/a.png", "agreements/l1/x.pdf", "reports/k/r.csv"]) {
      expect(bucketFor(key)).toBe("private-bkt");
      const url = new URL(await storage.publicUrl(key));
      expect(url.pathname).toBe(`/private-bkt/${key}`);
      expect(url.searchParams.get("X-Amz-Signature")).toBeTruthy();
    }
    const upload = await storage.createUploadUrl("properties/p1/b.jpg", "image/jpeg", 100);
    expect(new URL(upload.url).pathname).toBe("/public-bkt/properties/p1/b.jpg");
  });

  it("without a public bucket, everything stays in S3_BUCKET and private files are still presigned", async () => {
    const { storage, bucketFor } = await s3Storage({ S3_PUBLIC_BUCKET: "", S3_PUBLIC_BASE_URL: "https://pub.example.com" });
    expect(bucketFor("properties/p1/a.jpg")).toBe("private-bkt");
    expect(await storage.publicUrl("properties/p1/a.jpg")).toBe("https://pub.example.com/properties/p1/a.jpg");
    expect(new URL(await storage.publicUrl("kyc/u1/a.pdf")).searchParams.get("X-Amz-Signature")).toBeTruthy();
  });
});
