import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { env } from "../config/env.js";

const r2 = new S3Client({
  region: "auto",
  endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  },
});

export async function putPublicObject(input: { key: string; body: Buffer; contentType: string }): Promise<void> {
  await r2.send(new PutObjectCommand({
    Bucket: env.R2_BUCKET_NAME,
    Key: input.key,
    Body: input.body,
    ContentType: input.contentType,
    CacheControl: "public, max-age=31536000, immutable",
  }));
}

export async function deletePublicObject(key: string): Promise<void> {
  await r2.send(new DeleteObjectCommand({ Bucket: env.R2_BUCKET_NAME, Key: key }));
}

export async function getObjectBuffer(key: string): Promise<Buffer> {
  const result = await r2.send(new GetObjectCommand({ Bucket: env.R2_BUCKET_NAME, Key: key }));
  if (!result.Body) throw new Error("Object storage returned an empty logo");
  return Buffer.from(await result.Body.transformToByteArray());
}

export function publicObjectUrl(key: string): string {
  const encodedKey = key.split("/").map((segment) => encodeURIComponent(segment)).join("/");
  const base = env.R2_PUBLIC_BASE_URL.endsWith("/") ? env.R2_PUBLIC_BASE_URL : `${env.R2_PUBLIC_BASE_URL}/`;
  return new URL(encodedKey, base).toString();
}

