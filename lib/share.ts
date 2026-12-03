/**
 * Client-side workspace sharing via URL hash fragment (`#w=<mode>.<base64url>`).
 *
 * Self-contained with zero imports so both Next.js and Node's native `--test`
 * runner can execute this file directly without path-alias or extension issues.
 *
 * Privacy-first: the URL `#fragment` is never sent in HTTP requests, so shared
 * JSON stays strictly in the browser and never touches a server.
 */

export const SHARE_HASH_PARAM = "w";
export const SHORT_SHARE_HASH_PARAM = "s";
export const WARN_URL_LENGTH = 8_000;
export const MAX_URL_LENGTH = 65_536;
export const MAX_INPUT_BYTES = 2 * 1024 * 1024;
export const MAX_DECODED_BYTES = 2 * 1024 * 1024;
export const MAX_NAME_LENGTH = 120;
export const SHORT_SHARE_ID_RE = /^[A-Za-z0-9_-]{6,32}$/;
export const SHORT_SHARE_BLOB_RE = /^1\.[A-Za-z0-9_-]+$/;
export const MAX_ENCRYPTED_BLOB_CHARS = 700_000;
export const AES_KEY_BYTES = 32;
export const AES_IV_BYTES = 12;

export interface ShareableWorkspace {
  name: string;
  content: string;
}

export type ShareCodecMode = "0" | "1";

export interface EncodeShareOptions {
  compression?: "auto" | "raw" | "deflate";
}

export type EncodeShareResult =
  | {
      ok: true;
      url: string;
      hash: string;
      mode: ShareCodecMode;
      rawBytes: number;
      urlLength: number;
      warning: "long" | null;
    }
  | {
      ok: false;
      reason: "empty" | "too-large";
      rawBytes: number;
      urlLength?: number;
      maxUrlLength: number;
    };

export type DecodeShareResult =
  | { kind: "none" }
  | { kind: "ok"; workspace: ShareableWorkspace }
  | { kind: "error"; message: string };

export type EncryptShareResult =
  | { ok: true; blob: string; key: string; rawBytes: number }
  | { ok: false; reason: "empty" | "too-large" | "unsupported"; rawBytes: number };

export interface ShortShareRef {
  id: string;
  key: string;
}

export interface ShareWorkspaceItem {
  id: string;
  name: string;
  content: string;
  pinned?: boolean;
  folderId?: string;
}

export interface ShareFolderItem {
  id: string;
  name: string;
  collapsed?: boolean;
  color?: string;
}

export interface ShareGroupItem {
  openIds: string[];
  activeId: string;
}

export interface SharePersistState {
  workspaces: ShareWorkspaceItem[];
  activeId: string;
  activeTool: string;
  folders?: ShareFolderItem[];
  groups?: ShareGroupItem[];
  focused?: number;
}

interface ShareWirePayload {
  n: string;
  c: string;
}

const HIDDEN_EDITOR_TOOLS = new Set(["diff", "connstring"]);

/** Encode bytes as unpadded URL-safe base64 (`-` and `_`). */
export function toBase64Url(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decode unpadded or padded URL-safe base64 into bytes, or null if invalid. */
export function fromBase64Url(str: string): Uint8Array<ArrayBuffer> | null {
  if (!str || !/^[A-Za-z0-9_-]+$/.test(str) || str.length % 4 === 1) {
    return null;
  }
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Pipe bytes through a Web Streams transform (CompressionStream / DecompressionStream)
 * concurrently so large inputs never deadlock and output exceeding `maxOutputBytes`
 * is aborted cleanly without leaving unhandled rejections.
 */
export async function transformBytes(
  bytes: Uint8Array<ArrayBuffer>,
  stream: TransformStream<Uint8Array<ArrayBuffer>, Uint8Array>,
  maxOutputBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();

  const writePromise = (async () => {
    await writer.write(bytes);
    await writer.close();
    return null as unknown;
  })().catch((err: unknown) => err);

  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxOutputBytes) {
        await reader.cancel("Output exceeds maximum allowed size");
        throw new Error("Decompressed data exceeds maximum allowed size.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const writeErr = await writePromise;
  if (writeErr !== null) {
    throw writeErr instanceof Error ? writeErr : new Error(String(writeErr));
  }

  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Normalize a base URL to `${origin}${pathname}`, stripping query & hash. */
export function buildBaseUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.origin === "null") {
      throw new Error("opaque origin");
    }
    return `${u.origin}${u.pathname}`;
  } catch {
    const hashIdx = rawUrl.indexOf("#");
    const noHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
    const queryIdx = noHash.indexOf("?");
    return queryIdx >= 0 ? noHash.slice(0, queryIdx) : noHash;
  }
}

/** Extract the `w=` token from a URL hash string (with or without leading `#`). */
export function extractShareToken(hash: string): string | null {
  if (!hash) return null;
  const body = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!body) return null;
  const prefix = `${SHARE_HASH_PARAM}=`;
  for (const part of body.split("&")) {
    if (part.startsWith(prefix)) {
      const token = part.slice(prefix.length);
      return token.length > 0 ? token : null;
    }
  }
  return null;
}

/** Build `${origin}/s/${id}#${key}` from any current app URL. */
export function buildShortShareUrl(baseUrl: string, id: string, key: string): string {
  let origin = "";
  try {
    const u = new URL(baseUrl);
    if (u.origin !== "null") origin = u.origin;
  } catch {
    const noHash = baseUrl.split("#")[0];
    const noQuery = noHash.split("?")[0];
    const match = noQuery.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]+/);
    origin = match ? match[0] : "";
  }
  return `${origin}/s/${id}#${key}`;
}

/** Extract the `s=<id>.<key>` short-link reference from a URL hash. */
export function extractShortShareRef(hash: string): ShortShareRef | null {
  if (!hash) return null;
  const body = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!body) return null;
  const prefix = `${SHORT_SHARE_HASH_PARAM}=`;
  for (const part of body.split("&")) {
    if (part.startsWith(prefix)) {
      const val = part.slice(prefix.length);
      if (!val) return null;
      const dot = val.indexOf(".");
      if (dot < 0) return { id: val, key: "" };
      const id = val.slice(0, dot);
      if (!id) return null;
      return { id, key: val.slice(dot + 1) };
    }
  }
  return null;
}

/** Extract the decryption key from a `/s/[id]#<key>` (or `#k=<key>`) hash fragment. */
export function extractShortKeyFromHash(hash: string): string {
  const body = (hash.startsWith("#") ? hash.slice(1) : hash).trim();
  if (!body) return "";
  if (body.startsWith("k=")) {
    const amp = body.indexOf("&");
    return (amp >= 0 ? body.slice(2, amp) : body.slice(2)).trim();
  }
  return body;
}

/** True when the given URL hash contains a local (`#w=`) or short (`#s=`) workspace link. */
export function hasShareHash(hash: string): boolean {
  return extractShareToken(hash) !== null || extractShortShareRef(hash) !== null;
}

function toArrayBufferBytes(text: string): Uint8Array<ArrayBuffer> {
  const encoded = new TextEncoder().encode(text);
  const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  out.set(encoded);
  return out;
}

/** Encode a single workspace into a shareable `#w=...` URL. */
export async function encodeWorkspaceShare(
  workspace: ShareableWorkspace,
  baseUrl: string,
  opts?: EncodeShareOptions,
): Promise<EncodeShareResult> {
  if (workspace.content.trim() === "") {
    return {
      ok: false,
      reason: "empty",
      rawBytes: 0,
      maxUrlLength: MAX_URL_LENGTH,
    };
  }

  const name = workspace.name.trim().slice(0, MAX_NAME_LENGTH) || "Shared workspace";
  const payload: ShareWirePayload = { n: name, c: workspace.content };
  const rawBytes = toArrayBufferBytes(JSON.stringify(payload));

  if (rawBytes.byteLength > MAX_INPUT_BYTES) {
    return {
      ok: false,
      reason: "too-large",
      rawBytes: rawBytes.byteLength,
      maxUrlLength: MAX_URL_LENGTH,
    };
  }

  const compression = opts?.compression ?? "auto";
  let rawToken: string | null = null;
  let deflateToken: string | null = null;

  if (compression !== "deflate") {
    rawToken = `0.${toBase64Url(rawBytes)}`;
  }

  if (compression !== "raw") {
    if (typeof CompressionStream === "undefined") {
      if (compression === "deflate") {
        throw new Error("CompressionStream is not available in this browser.");
      }
    } else {
      try {
        const stream = new CompressionStream(
          "deflate-raw",
        ) as unknown as TransformStream<Uint8Array<ArrayBuffer>, Uint8Array>;
        const compressed = await transformBytes(rawBytes, stream, MAX_INPUT_BYTES);
        deflateToken = `1.${toBase64Url(compressed)}`;
      } catch (err) {
        if (compression === "deflate") throw err;
      }
    }
  }

  let mode: ShareCodecMode;
  let token: string;
  if (deflateToken && rawToken) {
    if (deflateToken.length < rawToken.length) {
      mode = "1";
      token = deflateToken;
    } else {
      mode = "0";
      token = rawToken;
    }
  } else if (deflateToken) {
    mode = "1";
    token = deflateToken;
  } else {
    mode = "0";
    token = rawToken!;
  }

  const hash = `#${SHARE_HASH_PARAM}=${token}`;
  const url = `${buildBaseUrl(baseUrl)}${hash}`;

  if (url.length > MAX_URL_LENGTH) {
    return {
      ok: false,
      reason: "too-large",
      rawBytes: rawBytes.byteLength,
      urlLength: url.length,
      maxUrlLength: MAX_URL_LENGTH,
    };
  }

  return {
    ok: true,
    url,
    hash,
    mode,
    rawBytes: rawBytes.byteLength,
    urlLength: url.length,
    warning: url.length > WARN_URL_LENGTH ? "long" : null,
  };
}

function parseWorkspacePayloadBytes(payloadBytes: Uint8Array): DecodeShareResult {
  const jsonText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
  const parsed: unknown = JSON.parse(jsonText);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      kind: "error",
      message: "Couldn't open shared link — invalid workspace payload.",
    };
  }

  const record = parsed as Record<string, unknown>;
  if (typeof record.n !== "string" || typeof record.c !== "string") {
    return {
      kind: "error",
      message: "Couldn't open shared link — missing workspace data.",
    };
  }

  const name = record.n.trim().slice(0, MAX_NAME_LENGTH) || "Shared workspace";
  return {
    kind: "ok",
    workspace: { name, content: record.c },
  };
}

/** Decode a `#w=...` URL hash into a workspace, returning errors safely without throwing. */
export async function decodeWorkspaceHash(hash: string): Promise<DecodeShareResult> {
  const token = extractShareToken(hash);
  if (token === null) return { kind: "none" };

  if (token.length > MAX_URL_LENGTH * 2) {
    return {
      kind: "error",
      message: "Shared link is too large to open.",
    };
  }

  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) {
    return {
      kind: "error",
      message: "Couldn't open shared link — the link format is invalid.",
    };
  }

  const mode = token.slice(0, dot);
  const b64 = token.slice(dot + 1);
  if (mode !== "0" && mode !== "1") {
    return {
      kind: "error",
      message: "Couldn't open shared link — unsupported link version.",
    };
  }

  const bytes = fromBase64Url(b64);
  if (!bytes) {
    return {
      kind: "error",
      message: "Couldn't open shared link — it looks incomplete or corrupted.",
    };
  }

  try {
    let payloadBytes: Uint8Array;
    if (mode === "1") {
      if (typeof DecompressionStream === "undefined") {
        return {
          kind: "error",
          message: "This browser doesn't support opening compressed shared links.",
        };
      }
      const stream = new DecompressionStream(
        "deflate-raw",
      ) as unknown as TransformStream<Uint8Array<ArrayBuffer>, Uint8Array>;
      payloadBytes = await transformBytes(bytes, stream, MAX_DECODED_BYTES);
    } else {
      if (bytes.byteLength > MAX_DECODED_BYTES) {
        return {
          kind: "error",
          message: "Shared workspace exceeds the maximum supported size.",
        };
      }
      payloadBytes = bytes;
    }

    return parseWorkspacePayloadBytes(payloadBytes);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (msg.includes("maximum allowed size")) {
      return {
        kind: "error",
        message: "Shared workspace exceeds the maximum supported size.",
      };
    }
    return {
      kind: "error",
      message: "Couldn't open shared link — it looks incomplete or corrupted.",
    };
  }
}

/**
 * Compress and AES-256-GCM encrypt a workspace in the browser before upload.
 * The random 256-bit key is returned separately so it stays in the URL `#fragment`.
 */
export async function encryptWorkspacePayload(
  workspace: ShareableWorkspace,
): Promise<EncryptShareResult> {
  if (workspace.content.trim() === "") {
    return { ok: false, reason: "empty", rawBytes: 0 };
  }
  if (typeof crypto === "undefined" || !crypto.subtle) {
    return { ok: false, reason: "unsupported", rawBytes: 0 };
  }

  const name = workspace.name.trim().slice(0, MAX_NAME_LENGTH) || "Shared workspace";
  const payload: ShareWirePayload = { n: name, c: workspace.content };
  const rawBytes = toArrayBufferBytes(JSON.stringify(payload));

  if (rawBytes.byteLength > MAX_INPUT_BYTES) {
    return { ok: false, reason: "too-large", rawBytes: rawBytes.byteLength };
  }

  let flag = 0;
  let inner: Uint8Array<ArrayBuffer> = rawBytes;
  if (typeof CompressionStream !== "undefined") {
    try {
      const stream = new CompressionStream(
        "deflate-raw",
      ) as unknown as TransformStream<Uint8Array<ArrayBuffer>, Uint8Array>;
      const compressed = await transformBytes(rawBytes, stream, MAX_INPUT_BYTES);
      if (compressed.byteLength < rawBytes.byteLength) {
        flag = 1;
        inner = compressed;
      }
    } catch {
      /* fall back to uncompressed framing */
    }
  }

  const framed = new Uint8Array(new ArrayBuffer(1 + inner.byteLength));
  framed[0] = flag;
  framed.set(inner, 1);

  const keyBytes = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(AES_KEY_BYTES)));
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(AES_IV_BYTES)));
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const cipherBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    cryptoKey,
    framed,
  );
  const cipherBytes = new Uint8Array(cipherBuf);
  const packed = new Uint8Array(new ArrayBuffer(AES_IV_BYTES + cipherBytes.byteLength));
  packed.set(iv, 0);
  packed.set(cipherBytes, AES_IV_BYTES);

  const blob = `1.${toBase64Url(packed)}`;
  if (blob.length > MAX_ENCRYPTED_BLOB_CHARS) {
    return { ok: false, reason: "too-large", rawBytes: rawBytes.byteLength };
  }

  return {
    ok: true,
    blob,
    key: toBase64Url(keyBytes),
    rawBytes: rawBytes.byteLength,
  };
}

/** Decrypt an AES-256-GCM short-link blob (`1.<base64url>`) using a 256-bit fragment key. */
export async function decryptWorkspacePayload(
  blob: string,
  keyB64: string,
): Promise<DecodeShareResult> {
  if (typeof crypto === "undefined" || !crypto.subtle) {
    return {
      kind: "error",
      message:
        "This browser doesn't support decrypting shared links here (HTTPS or localhost is required).",
    };
  }
  if (
    !SHORT_SHARE_BLOB_RE.test(blob) ||
    blob.length > MAX_ENCRYPTED_BLOB_CHARS + 64
  ) {
    return {
      kind: "error",
      message: "Couldn't decrypt shared link — the link may be incomplete or invalid.",
    };
  }

  const keyBytes = fromBase64Url(keyB64);
  if (!keyBytes || keyBytes.byteLength !== AES_KEY_BYTES) {
    return {
      kind: "error",
      message: "Couldn't decrypt shared link — the decryption key is missing or invalid.",
    };
  }

  const packed = fromBase64Url(blob.slice(2));
  if (!packed || packed.byteLength < AES_IV_BYTES + 1 + 16) {
    return {
      kind: "error",
      message: "Couldn't decrypt shared link — the link may be incomplete or invalid.",
    };
  }

  const iv = packed.slice(0, AES_IV_BYTES);
  const ciphertext = packed.slice(AES_IV_BYTES);

  try {
    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      { name: "AES-GCM" },
      false,
      ["decrypt"],
    );
    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      cryptoKey,
      ciphertext,
    );
    const framed = new Uint8Array(plainBuf);
    if (framed.byteLength < 1) {
      return {
        kind: "error",
        message: "Couldn't decrypt shared link — the link may be incomplete or invalid.",
      };
    }

    const flag = framed[0];
    const inner = framed.slice(1);
    let payloadBytes: Uint8Array;
    if (flag === 1) {
      if (typeof DecompressionStream === "undefined") {
        return {
          kind: "error",
          message: "This browser doesn't support opening compressed shared links.",
        };
      }
      const stream = new DecompressionStream(
        "deflate-raw",
      ) as unknown as TransformStream<Uint8Array<ArrayBuffer>, Uint8Array>;
      payloadBytes = await transformBytes(inner, stream, MAX_DECODED_BYTES);
    } else if (flag === 0) {
      if (inner.byteLength > MAX_DECODED_BYTES) {
        return {
          kind: "error",
          message: "Shared workspace exceeds the maximum supported size.",
        };
      }
      payloadBytes = inner;
    } else {
      return {
        kind: "error",
        message: "Couldn't open shared link — unsupported encrypted payload.",
      };
    }

    return parseWorkspacePayloadBytes(payloadBytes);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (msg.includes("maximum allowed size")) {
      return {
        kind: "error",
        message: "Shared workspace exceeds the maximum supported size.",
      };
    }
    return {
      kind: "error",
      message: "Couldn't decrypt shared link — the link may be incomplete or invalid.",
    };
  }
}

/** Pick a non-colliding workspace name when a different workspace already uses `desired`. */
export function uniqueShareName(
  desired: string,
  existing: { name: string }[],
): string {
  const taken = new Set(existing.map((w) => w.name));
  if (!taken.has(desired)) return desired;
  const first = `${desired} (shared)`;
  if (!taken.has(first)) return first;
  let n = 2;
  while (taken.has(`${desired} (shared ${n})`)) n++;
  return `${desired} (shared ${n})`;
}

/**
 * Merge a decoded shared workspace into persisted app state:
 * - Deduplicates exact `(name, content)` matches by focusing them.
 * - Replaces an untouched blank initial workspace (`Workspace 1`).
 * - Otherwise appends with a unique name and opens in the primary pane.
 */
export function applySharedWorkspace<S extends SharePersistState>(
  state: S,
  shared: ShareableWorkspace,
  createId: () => string,
): {
  state: S;
  workspaceId: string;
  workspaceName: string;
  deduplicated: boolean;
} {
  const baseGroups: ShareGroupItem[] =
    state.groups && state.groups.length > 0
      ? state.groups
      : [{ openIds: state.workspaces.map((w) => w.id), activeId: state.activeId }];

  const nextTool = HIDDEN_EDITOR_TOOLS.has(state.activeTool)
    ? "format"
    : state.activeTool;

  const match = state.workspaces.find(
    (w) => w.name === shared.name && w.content === shared.content,
  );
  if (match) {
    const first = baseGroups[0];
    const openIds = first.openIds.includes(match.id)
      ? first.openIds
      : [...first.openIds, match.id];
    const groups: ShareGroupItem[] = [
      { openIds, activeId: match.id },
      ...baseGroups.slice(1),
    ];
    return {
      state: {
        ...state,
        activeId: match.id,
        activeTool: nextTool,
        groups,
        focused: 0,
      },
      workspaceId: match.id,
      workspaceName: match.name,
      deduplicated: true,
    };
  }

  const isDefaultBlank =
    state.workspaces.length === 1 &&
    state.workspaces[0].content === "" &&
    state.workspaces[0].name === "Workspace 1" &&
    !state.workspaces[0].pinned &&
    (!state.folders || state.folders.length === 0);

  if (isDefaultBlank) {
    const id = createId();
    const ws: ShareWorkspaceItem = {
      id,
      name: shared.name,
      content: shared.content,
    };
    return {
      state: {
        ...state,
        workspaces: [ws],
        activeId: id,
        activeTool: nextTool,
        groups: [{ openIds: [id], activeId: id }],
        focused: 0,
      },
      workspaceId: id,
      workspaceName: ws.name,
      deduplicated: false,
    };
  }

  const id = createId();
  const name = uniqueShareName(shared.name, state.workspaces);
  const ws: ShareWorkspaceItem = {
    id,
    name,
    content: shared.content,
  };
  const first = baseGroups[0];
  const groups: ShareGroupItem[] = [
    { openIds: [...first.openIds, id], activeId: id },
    ...baseGroups.slice(1),
  ];
  return {
    state: {
      ...state,
      workspaces: [...state.workspaces, ws],
      activeId: id,
      activeTool: nextTool,
      groups,
      focused: 0,
    },
    workspaceId: id,
    workspaceName: ws.name,
    deduplicated: false,
  };
}

/** Human-readable byte size string (`512 B`, `4.2 KB`, `1.1 MB`). */
export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
