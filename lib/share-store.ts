/**
 * Server-side storage for zero-knowledge encrypted short workspace links.
 *
 * Uses Upstash Redis / Vercel KV REST API when configured via environment
 * variables, and falls back to atomic temporary-directory files for local
 * development / self-hosted Node servers.
 *
 * Imports only Node built-ins so both Next.js and `node --test` can load it
 * without path-alias or TypeScript extension issues.
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULT_TTL_SECONDS = 30 * 24 * 60 * 60;
export const MIN_TTL_SECONDS = 3600;
export const MAX_TTL_SECONDS = 365 * 24 * 60 * 60;
export const MIN_ENCRYPTED_BLOB_CHARS = 40;
export const MAX_ENCRYPTED_BLOB_CHARS = 700_000;
export const SHARE_ID_RE = /^[A-Za-z0-9_-]{6,32}$/;
export const SHARE_BLOB_RE = /^1\.[A-Za-z0-9_-]+$/;

const REDIS_KEY_PREFIX = "kuya:share:";
const MAX_ID_ATTEMPTS = 3;

export class ShareStoreError extends Error {
  readonly code: "unconfigured" | "unavailable";

  constructor(message: string, code: "unconfigured" | "unavailable") {
    super(message);
    this.name = "ShareStoreError";
    this.code = code;
  }
}

export interface CreateShortShareOptions {
  storeDir?: string;
  ttlSeconds?: number;
  generateId?: () => string;
}

export interface GetShortShareOptions {
  storeDir?: string;
}

export function isValidShareId(id: string): boolean {
  return SHARE_ID_RE.test(id);
}

export function isValidEncryptedBlob(data: unknown): data is string {
  return (
    typeof data === "string" &&
    data.length >= MIN_ENCRYPTED_BLOB_CHARS &&
    data.length <= MAX_ENCRYPTED_BLOB_CHARS &&
    SHARE_BLOB_RE.test(data)
  );
}

interface RedisConfig {
  url: string;
  token: string;
}

function resolveRedisConfig(): RedisConfig | null {
  const upstashUrl = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const upstashToken = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (upstashUrl && upstashToken) {
    return { url: upstashUrl.replace(/\/+$/, ""), token: upstashToken };
  }

  const kvUrl = process.env.KV_REST_API_URL?.trim();
  const kvToken = process.env.KV_REST_API_TOKEN?.trim();
  if (kvUrl && kvToken) {
    return { url: kvUrl.replace(/\/+$/, ""), token: kvToken };
  }

  return null;
}

function resolveTtlSeconds(override?: number): number {
  const raw =
    override !== undefined ? override : Number(process.env.SHARE_TTL_SECONDS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_TTL_SECONDS;
  return Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, Math.floor(raw)));
}

function generateShareId(): string {
  return randomBytes(8).toString("base64url").slice(0, 10);
}

function isServerlessWithoutCustomDir(storeDir?: string): boolean {
  return (
    !storeDir &&
    !process.env.SHARE_STORE_DIR?.trim() &&
    (process.env.VERCEL === "1" || Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME))
  );
}

function resolveStoreDir(storeDir?: string): string {
  return (
    storeDir ??
    (process.env.SHARE_STORE_DIR?.trim() ||
      path.join(os.tmpdir(), "kuya-json-shares"))
  );
}

async function runRedisCommand(
  redis: RedisConfig,
  command: (string | number)[],
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(redis.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${redis.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(command),
      cache: "no-store",
    });
  } catch {
    throw new ShareStoreError("Short link storage is unavailable.", "unavailable");
  }

  if (!res.ok) {
    throw new ShareStoreError("Short link storage returned an error.", "unavailable");
  }

  let body: { result?: unknown; error?: string };
  try {
    body = (await res.json()) as { result?: unknown; error?: string };
  } catch {
    throw new ShareStoreError("Invalid response from short link storage.", "unavailable");
  }

  if (body.error) {
    throw new ShareStoreError("Short link storage returned an error.", "unavailable");
  }
  return body.result;
}

export async function createShortShare(
  data: string,
  opts?: CreateShortShareOptions,
): Promise<{ id: string; expiresAt: number }> {
  if (!isValidEncryptedBlob(data)) {
    throw new Error("Invalid encrypted workspace payload.");
  }

  const ttlSeconds = resolveTtlSeconds(opts?.ttlSeconds);
  const expiresAt = Date.now() + ttlSeconds * 1000;
  const makeId = opts?.generateId ?? generateShareId;

  const redis = opts?.storeDir ? null : resolveRedisConfig();
  if (redis) {
    for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt++) {
      const id = makeId();
      if (!isValidShareId(id)) continue;
      const result = await runRedisCommand(redis, [
        "SET",
        `${REDIS_KEY_PREFIX}${id}`,
        data,
        "EX",
        ttlSeconds,
        "NX",
      ]);
      if (result === "OK") {
        return { id, expiresAt };
      }
    }
    throw new ShareStoreError("Failed to allocate a short link ID.", "unavailable");
  }

  if (isServerlessWithoutCustomDir(opts?.storeDir)) {
    throw new ShareStoreError(
      "Short link storage is not configured.",
      "unconfigured",
    );
  }

  const dir = resolveStoreDir(opts?.storeDir);
  try {
    await mkdir(dir, { recursive: true });
  } catch {
    throw new ShareStoreError("Short link storage is unavailable.", "unavailable");
  }

  const record = JSON.stringify({ d: data, exp: expiresAt });
  for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt++) {
    const id = makeId();
    if (!isValidShareId(id)) continue;
    const filePath = path.join(dir, `${id}.json`);
    try {
      await writeFile(filePath, record, { flag: "wx", encoding: "utf8" });
      return { id, expiresAt };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") continue;
      throw new ShareStoreError("Failed to store short link.", "unavailable");
    }
  }

  throw new ShareStoreError("Failed to allocate a short link ID.", "unavailable");
}

export async function getShortShare(
  id: string,
  opts?: GetShortShareOptions,
): Promise<{ data: string; expiresAt?: number } | null> {
  if (!isValidShareId(id)) return null;

  const redis = opts?.storeDir ? null : resolveRedisConfig();
  if (redis) {
    const result = await runRedisCommand(redis, [
      "GET",
      `${REDIS_KEY_PREFIX}${id}`,
    ]);
    return typeof result === "string" ? { data: result } : null;
  }

  if (isServerlessWithoutCustomDir(opts?.storeDir)) {
    throw new ShareStoreError(
      "Short link storage is not configured.",
      "unconfigured",
    );
  }

  const dir = resolveStoreDir(opts?.storeDir);
  const filePath = path.join(dir, `${id}.json`);

  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return null;
    throw new ShareStoreError("Failed to read short link.", "unavailable");
  }

  try {
    const parsed = JSON.parse(raw) as { d?: unknown; exp?: unknown };
    if (typeof parsed.exp === "number" && Date.now() > parsed.exp) {
      await unlink(filePath).catch(() => {});
      return null;
    }
    if (typeof parsed.d !== "string") return null;
    return {
      data: parsed.d,
      expiresAt: typeof parsed.exp === "number" ? parsed.exp : undefined,
    };
  } catch {
    return null;
  }
}
