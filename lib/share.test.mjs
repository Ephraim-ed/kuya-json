// Tests for workspace link sharing codec & state merging. Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  AES_IV_BYTES,
  AES_KEY_BYTES,
  MAX_INPUT_BYTES,
  MAX_NAME_LENGTH,
  MAX_URL_LENGTH,
  WARN_URL_LENGTH,
  applySharedWorkspace,
  buildBaseUrl,
  buildShortShareUrl,
  decodeWorkspaceHash,
  decryptWorkspacePayload,
  encodeWorkspaceShare,
  encryptWorkspacePayload,
  extractShareToken,
  extractShortKeyFromHash,
  extractShortShareRef,
  formatByteSize,
  fromBase64Url,
  hasShareHash,
  toBase64Url,
  transformBytes,
  uniqueShareName,
} from "./share.ts";

const BASE = "https://kuyajson.app/";

/** Deterministic pseudo-random hex generator so deflate cannot over-compress. */
function makeIncompressibleText(targetChars) {
  let state = 0x12345678;
  const chars = [];
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_";
  while (chars.length < targetChars) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    chars.push(alphabet[state & 63]);
    chars.push(alphabet[(state >>> 6) & 63]);
    chars.push(alphabet[(state >>> 12) & 63]);
    chars.push(alphabet[(state >>> 18) & 63]);
    chars.push(alphabet[(state >>> 24) & 63]);
  }
  return JSON.stringify({ data: chars.slice(0, targetChars).join("") });
}

test("round-trip: standard JSON, Unicode/emoji, -- comments, and invalid JSON draft", async () => {
  const cases = [
    { name: "Standard", content: '{\n  "hello": "world",\n  "n": 42\n}' },
    { name: "Emoji 🚀 日本語", content: '{"greeting":"Kumusta 👋 こんにちは"}' },
    {
      name: "Annotated",
      content: '-- top comment\n{\n  "port": 5432 -- postgres\n}',
    },
    { name: "Draft WIP", content: '{"incomplete": [1, 2,' },
  ];

  for (const ws of cases) {
    const encoded = await encodeWorkspaceShare(ws, BASE);
    assert.equal(encoded.ok, true, `encode failed for ${ws.name}`);
    assert.equal(encoded.url.startsWith(`${BASE}#w=`), true);
    const decoded = await decodeWorkspaceHash(encoded.hash);
    assert.deepEqual(decoded, { kind: "ok", workspace: ws });
  }
});

test("name sanitization: empty name falls back and >120 chars is clamped", async () => {
  const emptyName = await encodeWorkspaceShare(
    { name: "   ", content: '{"a":1}' },
    BASE,
  );
  assert.equal(emptyName.ok, true);
  const decEmpty = await decodeWorkspaceHash(emptyName.hash);
  assert.deepEqual(decEmpty, {
    kind: "ok",
    workspace: { name: "Shared workspace", content: '{"a":1}' },
  });

  const longName = "X".repeat(MAX_NAME_LENGTH + 40);
  const encLong = await encodeWorkspaceShare(
    { name: longName, content: '{"a":1}' },
    BASE,
  );
  assert.equal(encLong.ok, true);
  const decLong = await decodeWorkspaceHash(encLong.hash);
  assert.equal(decLong.kind, "ok");
  assert.equal(decLong.workspace.name.length, MAX_NAME_LENGTH);
  assert.equal(decLong.workspace.name, "X".repeat(MAX_NAME_LENGTH));
});

test("codec modes: supports explicit raw (0), deflate (1), and auto picks shorter", async () => {
  const tiny = { name: "A", content: "{}" };
  const rawTiny = await encodeWorkspaceShare(tiny, BASE, { compression: "raw" });
  const defTiny = await encodeWorkspaceShare(tiny, BASE, { compression: "deflate" });
  const autoTiny = await encodeWorkspaceShare(tiny, BASE, { compression: "auto" });

  assert.equal(rawTiny.ok, true);
  assert.equal(rawTiny.mode, "0");
  assert.equal(defTiny.ok, true);
  assert.equal(defTiny.mode, "1");
  assert.equal(autoTiny.ok, true);
  // Tiny payload compresses slightly larger or equal with deflate header vs raw,
  // or auto picks whichever token is strictly shorter.
  const expectedTinyMode = defTiny.urlLength < rawTiny.urlLength ? "1" : "0";
  assert.equal(autoTiny.mode, expectedTinyMode);

  const repetitive = {
    name: "Users",
    content: JSON.stringify(
      Array.from({ length: 40 }, (_, i) => ({
        id: i,
        role: "member",
        active: true,
        department: "engineering",
      })),
      null,
      2,
    ),
  };
  const rawBig = await encodeWorkspaceShare(repetitive, BASE, { compression: "raw" });
  const defBig = await encodeWorkspaceShare(repetitive, BASE, { compression: "deflate" });
  const autoBig = await encodeWorkspaceShare(repetitive, BASE, { compression: "auto" });

  assert.equal(rawBig.ok, true);
  assert.equal(defBig.ok, true);
  assert.equal(autoBig.ok, true);
  assert.equal(autoBig.mode, "1");
  assert.ok(defBig.urlLength < rawBig.urlLength);

  assert.deepEqual(await decodeWorkspaceHash(rawBig.hash), {
    kind: "ok",
    workspace: repetitive,
  });
  assert.deepEqual(await decodeWorkspaceHash(defBig.hash), {
    kind: "ok",
    workspace: repetitive,
  });
});

test("buildBaseUrl and encodeWorkspaceShare strip existing query and hash", async () => {
  assert.equal(
    buildBaseUrl("https://example.com/app/?foo=1&bar=2#old=hash"),
    "https://example.com/app/",
  );
  const enc = await encodeWorkspaceShare(
    { name: "Clean", content: '{"ok":true}' },
    "https://example.com/sub/?utm=1#stale",
  );
  assert.equal(enc.ok, true);
  assert.ok(enc.url.startsWith("https://example.com/sub/#w="));
  assert.ok(!enc.url.includes("utm=1"));
  assert.ok(!enc.url.includes("stale"));
});

test("hash extraction: recognizes #w=..., w=..., embedded params, and ignores unrelated hashes", async () => {
  const enc = await encodeWorkspaceShare(
    { name: "Param", content: '{"k":1}' },
    BASE,
  );
  assert.equal(enc.ok, true);
  const token = enc.hash.slice(3); // after "#w="

  assert.equal(extractShareToken(""), null);
  assert.equal(extractShareToken("#"), null);
  assert.equal(extractShareToken("#section-2"), null);
  assert.equal(hasShareHash("#section-2"), false);
  assert.equal(extractShareToken(`#w=${token}`), token);
  assert.equal(extractShareToken(`w=${token}`), token);
  assert.equal(extractShareToken(`#other=1&w=${token}&tail=2`), token);
  assert.equal(hasShareHash(`#other=1&w=${token}&tail=2`), true);

  assert.deepEqual(await decodeWorkspaceHash(""), { kind: "none" });
  assert.deepEqual(await decodeWorkspaceHash("#section"), { kind: "none" });
  assert.deepEqual(
    await decodeWorkspaceHash(`#other=1&w=${token}&tail=2`),
    { kind: "ok", workspace: { name: "Param", content: '{"k":1}' } },
  );
});

test("empty or whitespace-only workspace returns reason empty", async () => {
  for (const content of ["", "   \n\t  "]) {
    const res = await encodeWorkspaceShare({ name: "Empty", content }, BASE);
    assert.deepEqual(res, {
      ok: false,
      reason: "empty",
      rawBytes: 0,
      maxUrlLength: MAX_URL_LENGTH,
    });
  }
});

test("warning threshold (>8000 chars) and hard URL/input caps (>65536 chars, >2 MB)", async () => {
  // ~10 KB incompressible payload -> URL comfortably between 8,000 and 65,536 chars
  const medium = makeIncompressibleText(10_500);
  const warnRes = await encodeWorkspaceShare({ name: "Medium", content: medium }, BASE);
  assert.equal(warnRes.ok, true);
  assert.ok(warnRes.urlLength > WARN_URL_LENGTH);
  assert.ok(warnRes.urlLength <= MAX_URL_LENGTH);
  assert.equal(warnRes.warning, "long");

  const decMedium = await decodeWorkspaceHash(warnRes.hash);
  assert.deepEqual(decMedium, {
    kind: "ok",
    workspace: { name: "Medium", content: medium },
  });

  // ~70 KB incompressible payload -> compressed base64url URL exceeds 65,536 chars
  const tooLongForUrl = makeIncompressibleText(70_000);
  const urlCapRes = await encodeWorkspaceShare(
    { name: "TooLong", content: tooLongForUrl },
    BASE,
  );
  assert.equal(urlCapRes.ok, false);
  assert.equal(urlCapRes.reason, "too-large");
  assert.ok(urlCapRes.urlLength > MAX_URL_LENGTH);

  // >2 MB raw payload fails fast at MAX_INPUT_BYTES
  const overInputCap = "a".repeat(MAX_INPUT_BYTES + 128);
  const inputCapRes = await encodeWorkspaceShare(
    { name: "Huge", content: overInputCap },
    BASE,
  );
  assert.equal(inputCapRes.ok, false);
  assert.equal(inputCapRes.reason, "too-large");
  assert.ok(inputCapRes.rawBytes > MAX_INPUT_BYTES);
});

test("decode errors: corrupt base64, truncated deflate, bad version/format/shape, invalid UTF-8", async () => {
  const validDeflate = await encodeWorkspaceShare(
    { name: "Valid", content: JSON.stringify({ list: [1, 2, 3, 4, 5, 6, 7, 8] }) },
    BASE,
    { compression: "deflate" },
  );
  assert.equal(validDeflate.ok, true);
  const truncatedDeflate = validDeflate.hash.slice(0, -6);

  const nonJson = toBase64Url(new TextEncoder().encode("not valid json"));
  const arrayJson = toBase64Url(new TextEncoder().encode("[]"));
  const missingContent = toBase64Url(new TextEncoder().encode('{"n":"only"}'));
  const wrongContentType = toBase64Url(new TextEncoder().encode('{"n":"a","c":123}'));
  const badUtf8 = toBase64Url(new Uint8Array([0xff, 0xfe, 0xfd]));

  const badHashes = [
    "#w=0.!!!",
    "#w=0.a",
    "#w=0abc",
    "#w=0.",
    "#w=9.abc",
    truncatedDeflate,
    `#w=0.${nonJson}`,
    `#w=0.${arrayJson}`,
    `#w=0.${missingContent}`,
    `#w=0.${wrongContentType}`,
    `#w=0.${badUtf8}`,
  ];

  for (const h of badHashes) {
    const res = await decodeWorkspaceHash(h);
    assert.equal(res.kind, "error", `expected error for ${h}`);
    assert.ok(res.message.length > 0);
  }
});

test("decompression bomb protection rejects >2 MB inflated payload cleanly", async () => {
  const big = JSON.stringify({ n: "Bomb", c: "A".repeat(2_600_000) });
  const encoded = new TextEncoder().encode(big);
  const bytes = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  bytes.set(encoded);

  const compressed = await transformBytes(
    bytes,
    new CompressionStream("deflate-raw"),
    3 * 1024 * 1024,
  );
  const hash = `#w=1.${toBase64Url(compressed)}`;
  // Token itself is tiny (well under MAX_URL_LENGTH), so it passes length checks
  // and must be caught during streaming decompression.
  assert.ok(hash.length < 10_000);

  const res = await decodeWorkspaceHash(hash);
  assert.equal(res.kind, "error");
  assert.match(res.message, /maximum supported size/i);
});

test("applySharedWorkspace: replaces untouched default, appends otherwise, deduplicates, disambiguates, switches hidden-editor tools", () => {
  let seq = 0;
  const nextId = () => `id_${++seq}`;

  // 1. Replaces untouched default blank workspace
  const blankState = {
    workspaces: [{ id: "w0", name: "Workspace 1", content: "" }],
    activeId: "w0",
    activeTool: "format",
    folders: [],
    groups: [{ openIds: ["w0"], activeId: "w0" }],
    focused: 0,
  };
  const r1 = applySharedWorkspace(
    blankState,
    { name: "Config", content: '{"env":"prod"}' },
    nextId,
  );
  assert.equal(r1.deduplicated, false);
  assert.equal(r1.workspaceName, "Config");
  assert.equal(r1.state.workspaces.length, 1);
  assert.deepEqual(r1.state.workspaces[0], {
    id: "id_1",
    name: "Config",
    content: '{"env":"prod"}',
  });
  assert.deepEqual(r1.state.groups, [{ openIds: ["id_1"], activeId: "id_1" }]);

  // 2. Deduplicates exact (name, content) match and preserves folders/split group
  const populated = {
    workspaces: [
      { id: "a", name: "Config", content: '{"env":"prod"}', folderId: "f1" },
      { id: "b", name: "Other", content: '{"x":1}' },
    ],
    activeId: "b",
    activeTool: "convert",
    folders: [{ id: "f1", name: "Folder 1" }],
    groups: [
      { openIds: ["b"], activeId: "b" },
      { openIds: ["b"], activeId: "b" },
    ],
    focused: 1,
  };
  const r2 = applySharedWorkspace(
    populated,
    { name: "Config", content: '{"env":"prod"}' },
    nextId,
  );
  assert.equal(r2.deduplicated, true);
  assert.equal(r2.workspaceId, "a");
  assert.equal(r2.state.workspaces.length, 2);
  assert.equal(r2.state.activeTool, "convert"); // stays on convert
  assert.equal(r2.state.focused, 0);
  assert.deepEqual(r2.state.groups, [
    { openIds: ["b", "a"], activeId: "a" },
    { openIds: ["b"], activeId: "b" },
  ]);

  // 3. Appends and disambiguates duplicate names with different content
  assert.equal(uniqueShareName("Fresh", [{ name: "Config" }]), "Fresh");
  assert.equal(uniqueShareName("Config", [{ name: "Config" }]), "Config (shared)");
  assert.equal(
    uniqueShareName("Config", [{ name: "Config" }, { name: "Config (shared)" }]),
    "Config (shared 2)",
  );

  const r3 = applySharedWorkspace(
    populated,
    { name: "Config", content: '{"env":"staging"}' },
    nextId,
  );
  assert.equal(r3.deduplicated, false);
  assert.equal(r3.workspaceName, "Config (shared)");
  assert.equal(r3.state.workspaces.length, 3);
  assert.equal(r3.state.folders.length, 1);

  const r4 = applySharedWorkspace(
    r3.state,
    { name: "Config", content: '{"env":"dev"}' },
    nextId,
  );
  assert.equal(r4.workspaceName, "Config (shared 2)");

  // 4. Switches hidden-editor tools (diff, connstring) to format
  for (const hiddenTool of ["diff", "connstring"]) {
    const res = applySharedWorkspace(
      { ...blankState, activeTool: hiddenTool },
      { name: "API", content: '{"ok":true}' },
      nextId,
    );
    assert.equal(res.state.activeTool, "format");
  }
});

test("round-trip demo.json under WARN_URL_LENGTH", async () => {
  const demoContent = readFileSync(new URL("../demo.json", import.meta.url), "utf8");
  const res = await encodeWorkspaceShare(
    { name: "demo.json", content: demoContent },
    BASE,
  );
  assert.equal(res.ok, true);
  assert.ok(res.urlLength <= WARN_URL_LENGTH);
  assert.equal(res.warning, null);

  const dec = await decodeWorkspaceHash(res.hash);
  assert.deepEqual(dec, {
    kind: "ok",
    workspace: { name: "demo.json", content: demoContent },
  });
});

test("formatByteSize formats B, KB, and MB cleanly", () => {
  assert.equal(formatByteSize(512), "512 B");
  assert.equal(formatByteSize(4300), "4.2 KB");
  assert.equal(formatByteSize(1153434), "1.1 MB");
});

test("E2EE encrypt/decrypt round-trips JSON, Unicode, -- comments, drafts, and 300 KB payload", async () => {
  const bigItems = Array.from({ length: 3000 }, (_, i) => ({
    id: i,
    label: `item-${i}`,
    ok: i % 2 === 0,
    note: "repeated payload text for size check",
  }));
  const largeJson = JSON.stringify(bigItems, null, 2);
  assert.ok(largeJson.length > 300_000);

  const cases = [
    { name: "Standard", content: '{"hello":"world","n":1}' },
    { name: "Unicode 🚀 日本語", content: '{"msg":"Kumusta 👋"}' },
    { name: "Comments", content: '-- note\n{\n  "port": 5432\n}' },
    { name: "Draft", content: '{"partial": [1, 2,' },
    { name: "Large 300KB", content: largeJson },
  ];

  for (const ws of cases) {
    const enc = await encryptWorkspacePayload(ws);
    assert.equal(enc.ok, true, `encrypt failed for ${ws.name}`);
    assert.ok(enc.blob.startsWith("1."));
    const dec = await decryptWorkspacePayload(enc.blob, enc.key);
    assert.deepEqual(dec, { kind: "ok", workspace: ws });
  }
});

test("E2EE encrypt rejects empty and >2 MB payloads; decrypt rejects wrong key, tampered or malformed blobs", async () => {
  assert.deepEqual(
    await encryptWorkspacePayload({ name: "Empty", content: "  \n " }),
    { ok: false, reason: "empty", rawBytes: 0 },
  );

  const overCap = await encryptWorkspacePayload({
    name: "Huge",
    content: "x".repeat(MAX_INPUT_BYTES + 128),
  });
  assert.equal(overCap.ok, false);
  assert.equal(overCap.reason, "too-large");

  const valid = await encryptWorkspacePayload({
    name: "Secret",
    content: '{"token":"abc123"}',
  });
  assert.equal(valid.ok, true);

  // Wrong key (valid length, different bytes)
  const otherKey = toBase64Url(crypto.getRandomValues(new Uint8Array(AES_KEY_BYTES)));
  const wrongKeyRes = await decryptWorkspacePayload(valid.blob, otherKey);
  assert.equal(wrongKeyRes.kind, "error");

  // Tampered ciphertext byte
  const packed = fromBase64Url(valid.blob.slice(2));
  assert.ok(packed);
  packed[AES_IV_BYTES + 2] ^= 0xff;
  const tamperedBlob = `1.${toBase64Url(packed)}`;
  assert.equal((await decryptWorkspacePayload(tamperedBlob, valid.key)).kind, "error");

  // Truncated / malformed / missing key
  for (const [b, k] of [
    [valid.blob.slice(0, 20), valid.key],
    ["2.abcdef", valid.key],
    ["not-a-blob", valid.key],
    [valid.blob, ""],
    [valid.blob, "short"],
  ]) {
    assert.equal((await decryptWorkspacePayload(b, k)).kind, "error");
  }
});

test("E2EE decompression bomb inside valid AES-GCM ciphertext is rejected safely", async () => {
  const big = JSON.stringify({ n: "Bomb", c: "B".repeat(2_600_000) });
  const encoded = new TextEncoder().encode(big);
  const raw = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  raw.set(encoded);

  const compressed = await transformBytes(
    raw,
    new CompressionStream("deflate-raw"),
    3 * 1024 * 1024,
  );
  const framed = new Uint8Array(new ArrayBuffer(1 + compressed.byteLength));
  framed[0] = 1;
  framed.set(compressed, 1);

  const keyBytes = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(AES_KEY_BYTES)));
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(AES_IV_BYTES)));
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, cryptoKey, framed),
  );
  const packed = new Uint8Array(new ArrayBuffer(AES_IV_BYTES + cipher.byteLength));
  packed.set(iv, 0);
  packed.set(cipher, AES_IV_BYTES);

  const res = await decryptWorkspacePayload(
    `1.${toBase64Url(packed)}`,
    toBase64Url(keyBytes),
  );
  assert.equal(res.kind, "error");
  assert.match(res.message, /maximum supported size/i);
});

test("short link URL builders and hash extractors handle #s=... and #w=... formats", () => {
  assert.equal(
    buildShortShareUrl("https://kuyajson.app/foo?x=1#bar", "AbCdEf1234", "secretKey"),
    "https://kuyajson.app/s/AbCdEf1234#secretKey",
  );

  assert.deepEqual(extractShortShareRef("#s=AbCdEf1234.secretKey"), {
    id: "AbCdEf1234",
    key: "secretKey",
  });
  assert.deepEqual(extractShortShareRef("#s=AbCdEf1234"), {
    id: "AbCdEf1234",
    key: "",
  });
  assert.deepEqual(extractShortShareRef("#foo=1&s=AbCdEf1234.secretKey&bar=2"), {
    id: "AbCdEf1234",
    key: "secretKey",
  });
  assert.equal(extractShortShareRef("#section"), null);

  assert.equal(extractShortKeyFromHash("#secretKey"), "secretKey");
  assert.equal(extractShortKeyFromHash("#k=secretKey&x=1"), "secretKey");
  assert.equal(extractShortKeyFromHash(""), "");

  assert.equal(hasShareHash("#s=AbCdEf1234.secretKey"), true);
  assert.equal(hasShareHash("#w=0.abc"), true);
  assert.equal(hasShareHash("#other=1"), false);
});
