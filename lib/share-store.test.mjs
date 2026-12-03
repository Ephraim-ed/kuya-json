// Tests for server-side encrypted short-link storage backends. Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ShareStoreError,
  createShortShare,
  getShortShare,
  isValidEncryptedBlob,
  isValidShareId,
} from "./share-store.ts";

const SAMPLE_BLOB = `1.${"A".repeat(48)}`;

const ENV_KEYS = [
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
  "KV_REST_API_URL",
  "KV_REST_API_TOKEN",
  "VERCEL",
  "AWS_LAMBDA_FUNCTION_NAME",
  "SHARE_STORE_DIR",
  "SHARE_TTL_SECONDS",
];

async function withEnv(overrides, fn) {
  const prev = new Map();
  for (const k of ENV_KEYS) {
    prev.set(k, process.env[k]);
    delete process.env[k];
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const k of ENV_KEYS) {
      const old = prev.get(k);
      if (old === undefined) delete process.env[k];
      else process.env[k] = old;
    }
  }
}

test("validation: checks share IDs and encrypted blobs", () => {
  assert.equal(isValidShareId("AbCdEf1234"), true);
  assert.equal(isValidShareId("short"), false);
  assert.equal(isValidShareId("../etc/passwd"), false);

  assert.equal(isValidEncryptedBlob(SAMPLE_BLOB), true);
  assert.equal(isValidEncryptedBlob("0." + "A".repeat(48)), false);
  assert.equal(isValidEncryptedBlob("1.tiny"), false);
  assert.equal(isValidEncryptedBlob(null), false);
});

test("local filesystem store: creates, reads, retries ID collisions, and handles missing IDs", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kuya-share-test-"));
  try {
    const a = await createShortShare(SAMPLE_BLOB, { storeDir: dir });
    const b = await createShortShare(SAMPLE_BLOB, { storeDir: dir });
    assert.notEqual(a.id, b.id);
    assert.ok(isValidShareId(a.id));

    const loaded = await getShortShare(a.id, { storeDir: dir });
    assert.equal(loaded?.data, SAMPLE_BLOB);
    assert.equal(await getShortShare("nonexistent1", { storeDir: dir }), null);
    assert.equal(await getShortShare("bad/id", { storeDir: dir }), null);

    // Collision retry when generateId repeats an existing ID first
    const ids = [a.id, "FreshId999"];
    const retried = await createShortShare(SAMPLE_BLOB, {
      storeDir: dir,
      generateId: () => ids.shift() ?? "Fallback99",
    });
    assert.equal(retried.id, "FreshId999");

    await assert.rejects(() => createShortShare("bad", { storeDir: dir }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("local filesystem store: expired TTL returns null and cleans up file", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kuya-share-ttl-"));
  const realNow = Date.now;
  try {
    let now = 1_700_000_000_000;
    Date.now = () => now;

    const created = await createShortShare(SAMPLE_BLOB, {
      storeDir: dir,
      ttlSeconds: 3600,
    });
    assert.equal((await getShortShare(created.id, { storeDir: dir }))?.data, SAMPLE_BLOB);

    now += 3600 * 1000 + 1000;
    assert.equal(await getShortShare(created.id, { storeDir: dir }), null);

    await assert.rejects(() =>
      access(path.join(dir, `${created.id}.json`)),
    );
  } finally {
    Date.now = realNow;
    await rm(dir, { recursive: true, force: true });
  }
});

test("Upstash Redis REST backend: sends SET EX NX (retrying collisions) and GET", async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  let setAttempt = 0;

  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body ?? "[]"));
    calls.push({ url, auth: init?.headers?.Authorization, body });
    if (body[0] === "SET") {
      setAttempt++;
      return new Response(
        JSON.stringify({ result: setAttempt === 1 ? null : "OK" }),
        { status: 200 },
      );
    }
    if (body[0] === "GET") {
      return new Response(JSON.stringify({ result: SAMPLE_BLOB }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ result: null }), { status: 200 });
  };

  try {
    await withEnv(
      {
        UPSTASH_REDIS_REST_URL: "https://example.upstash.io/",
        UPSTASH_REDIS_REST_TOKEN: "tok_upstash",
      },
      async () => {
        const ids = ["CollideId1", "UniqueId22"];
        const created = await createShortShare(SAMPLE_BLOB, {
          ttlSeconds: 7200,
          generateId: () => ids.shift() ?? "BackupId33",
        });
        assert.equal(created.id, "UniqueId22");
        assert.equal(calls.length, 2);
        assert.equal(calls[0].url, "https://example.upstash.io");
        assert.equal(calls[0].auth, "Bearer tok_upstash");
        assert.deepEqual(calls[1].body, [
          "SET",
          "kuya:share:UniqueId22",
          SAMPLE_BLOB,
          "EX",
          7200,
          "NX",
        ]);

        const got = await getShortShare("UniqueId22");
        assert.deepEqual(got, { data: SAMPLE_BLOB });
        assert.deepEqual(calls[2].body, ["GET", "kuya:share:UniqueId22"]);
      },
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("Vercel KV REST env vars work identically to Upstash", async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({
      url,
      auth: init?.headers?.Authorization,
      body: JSON.parse(String(init?.body ?? "[]")),
    });
    return new Response(JSON.stringify({ result: "OK" }), { status: 200 });
  };

  try {
    await withEnv(
      {
        KV_REST_API_URL: "https://kv.vercel-storage.com",
        KV_REST_API_TOKEN: "tok_kv",
      },
      async () => {
        const res = await createShortShare(SAMPLE_BLOB, {
          generateId: () => "KvTestId12",
        });
        assert.equal(res.id, "KvTestId12");
        assert.equal(calls[0].url, "https://kv.vercel-storage.com");
        assert.equal(calls[0].auth, "Bearer tok_kv");
      },
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("serverless environment without Redis env vars throws ShareStoreError(unconfigured)", async () => {
  await withEnv({ VERCEL: "1" }, async () => {
    await assert.rejects(
      () => createShortShare(SAMPLE_BLOB),
      (err) => err instanceof ShareStoreError && err.code === "unconfigured",
    );
    await assert.rejects(
      () => getShortShare("AbCdEf1234"),
      (err) => err instanceof ShareStoreError && err.code === "unconfigured",
    );
  });
});
