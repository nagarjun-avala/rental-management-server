/**
 * One-off: copy property photos (properties/...) from S3_BUCKET to S3_PUBLIC_BUCKET, for the move to two buckets.
 *   npm run storage:copy-photos              (development, reads .env)
 *   npm run storage:copy-photos:start        (Render shell, after a build)
 * Safe to run more than once: objects already in the public bucket are skipped. Nothing is deleted.
 * Both buckets must be reachable with the same S3 credentials (true for two buckets in one R2 account).
 */
import { CopyObjectCommand, HeadObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { config } from "../config";
import { logger } from "../lib/logger";
import { PUBLIC_PREFIXES } from "../lib/storage";

async function main() {
  if (config.STORAGE_DRIVER !== "s3") throw new Error("STORAGE_DRIVER is not s3; nothing to copy.");
  const target = config.S3_PUBLIC_BUCKET;
  if (!target) throw new Error("Set S3_PUBLIC_BUCKET to the new public bucket first.");
  if (target === config.S3_BUCKET) throw new Error("S3_PUBLIC_BUCKET must be a different bucket from S3_BUCKET.");
  const client = new S3Client({
    region: config.S3_REGION,
    endpoint: config.S3_ENDPOINT,
    forcePathStyle: config.S3_FORCE_PATH_STYLE,
    credentials:
      config.S3_ACCESS_KEY_ID && config.S3_SECRET_ACCESS_KEY ? { accessKeyId: config.S3_ACCESS_KEY_ID, secretAccessKey: config.S3_SECRET_ACCESS_KEY } : undefined,
  });
  let copied = 0;
  let skipped = 0;
  for (const prefix of PUBLIC_PREFIXES) {
    let token: string | undefined;
    do {
      const page = await client.send(new ListObjectsV2Command({ Bucket: config.S3_BUCKET, Prefix: prefix, ContinuationToken: token }));
      for (const obj of page.Contents ?? []) {
        if (!obj.Key) continue;
        const exists = await client.send(new HeadObjectCommand({ Bucket: target, Key: obj.Key })).then(() => true, () => false);
        if (exists) {
          skipped += 1;
          continue;
        }
        await client.send(new CopyObjectCommand({ Bucket: target, Key: obj.Key, CopySource: `${config.S3_BUCKET}/${encodeURIComponent(obj.Key).replace(/%2F/g, "/")}` }));
        copied += 1;
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }
  logger.info({ copied, skipped, from: config.S3_BUCKET, to: target }, "Property photos copied to the public bucket");
}

main().then(
  () => process.exit(0),
  (err) => {
    logger.error({ err }, "Copying property photos failed");
    process.exit(1);
  },
);
