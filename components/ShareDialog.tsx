"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Copy,
  Download,
  Link2,
  Loader2,
  Lock,
  RefreshCw,
  ShieldCheck,
  X,
} from "lucide-react";
import { Dialog } from "./ui/dialog";
import { Banner, Button, Switch, useToast } from "./ui";
import { copyText } from "@/lib/clipboard";
import { downloadText } from "@/lib/download";
import { hasComments } from "@/lib/json/comments";
import {
  MAX_NAME_LENGTH,
  MAX_URL_LENGTH,
  buildShortShareUrl,
  encodeWorkspaceShare,
  encryptWorkspacePayload,
  formatByteSize,
  type EncodeShareResult,
  type ShareableWorkspace,
} from "@/lib/share";

interface Props {
  workspace: ShareableWorkspace | null;
  onClose: () => void;
}

type ShareMode = "short" | "local";
type FallbackReason = "offline" | "unconfigured" | "unsupported";

interface ShortState {
  status: "idle" | "loading" | "ready" | "fallback" | "empty" | "too-large";
  url?: string;
  expiresAt?: number;
  rawBytes?: number;
  fallbackReason?: FallbackReason;
}

interface CachedShortLink {
  url: string;
  expiresAt: number;
  rawBytes: number;
}

const MAX_CACHE_ENTRIES = 20;
const shortLinkCache = new Map<string, CachedShortLink>();

function setShortCache(key: string, entry: CachedShortLink) {
  if (shortLinkCache.size >= MAX_CACHE_ENTRIES && !shortLinkCache.has(key)) {
    const oldest = shortLinkCache.keys().next().value;
    if (oldest !== undefined) shortLinkCache.delete(oldest);
  }
  shortLinkCache.set(key, entry);
}

/**
 * Modal for sharing a single workspace.
 * Auto-creates an E2E-encrypted short link (`/s/<id>#<key>`) when opened, and
 * falls back automatically to a self-contained offline `#w=...` URL if unavailable.
 */
export default function ShareDialog({ workspace, onClose }: Props) {
  const toast = useToast();
  const shownRef = useRef<ShareableWorkspace | null>(null);
  if (workspace) shownRef.current = workspace;
  const active = workspace ?? shownRef.current;

  const [mode, setMode] = useState<ShareMode>("short");
  const [title, setTitle] = useState("");
  const [minify, setMinify] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [shortState, setShortState] = useState<ShortState>({ status: "idle" });
  const [localResult, setLocalResult] = useState<EncodeShareResult | null>(null);
  const [copied, setCopied] = useState(false);

  const copyBtnRef = useRef<HTMLButtonElement>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const settledWorkspaceRef = useRef<ShareableWorkspace | null>(null);
  const prevRetryRef = useRef(0);

  useEffect(() => {
    return () => window.clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    if (!workspace) {
      settledWorkspaceRef.current = null;
      return;
    }
    setMode("short");
    setTitle(workspace.name);
    setMinify(false);
    setCopied(false);
    setShortState({ status: "idle" });
    setLocalResult(null);
  }, [workspace]);

  const content = active?.content ?? "";
  const minifiedContent = useMemo(() => {
    if (content.trim() === "" || hasComments(content)) return null;
    try {
      const compact = JSON.stringify(JSON.parse(content));
      return compact.length < content.length ? compact : null;
    } catch {
      return null;
    }
  }, [content]);

  const showingLocal =
    mode === "local" || (mode === "short" && shortState.status === "fallback");

  // Auto-shorten when in "short" mode (immediate on open/retry, 500ms debounce on title edits).
  useEffect(() => {
    if (!workspace || mode !== "short") return;

    if (workspace.content.trim() === "") {
      settledWorkspaceRef.current = workspace;
      prevRetryRef.current = retryCount;
      setShortState({ status: "empty" });
      return;
    }

    const normalizedName =
      title.trim().slice(0, MAX_NAME_LENGTH) || "Shared workspace";
    const cacheKey = `${window.location.origin}\0${normalizedName}\0${workspace.content}`;
    const cached = shortLinkCache.get(cacheKey);
    if (cached && cached.expiresAt - Date.now() > 60_000) {
      settledWorkspaceRef.current = workspace;
      prevRetryRef.current = retryCount;
      setCopied(false);
      setShortState({
        status: "ready",
        url: cached.url,
        expiresAt: cached.expiresAt,
        rawBytes: cached.rawBytes,
      });
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    const isInitialOrRetry =
      settledWorkspaceRef.current !== workspace ||
      prevRetryRef.current !== retryCount;
    const delayMs = isInitialOrRetry ? 0 : 500;

    setCopied(false);
    setShortState({ status: "loading" });

    const timer = window.setTimeout(async () => {
      try {
        const encrypted = await encryptWorkspacePayload({
          name: normalizedName,
          content: workspace.content,
        });
        if (cancelled) return;

        if (!encrypted.ok) {
          settledWorkspaceRef.current = workspace;
          prevRetryRef.current = retryCount;
          if (encrypted.reason === "empty") {
            setShortState({ status: "empty" });
          } else if (encrypted.reason === "unsupported") {
            setShortState({
              status: "fallback",
              fallbackReason: "unsupported",
            });
          } else {
            setShortState({
              status: "too-large",
              rawBytes: encrypted.rawBytes,
            });
          }
          return;
        }

        const res = await fetch("/api/share", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ data: encrypted.blob }),
          signal: controller.signal,
        });
        if (cancelled) return;

        settledWorkspaceRef.current = workspace;
        prevRetryRef.current = retryCount;

        let body: { id?: unknown; expiresAt?: unknown; code?: unknown } | null =
          null;
        try {
          body = (await res.json()) as {
            id?: unknown;
            expiresAt?: unknown;
            code?: unknown;
          };
        } catch {
          body = null;
        }
        if (cancelled) return;

        if (
          res.ok &&
          typeof body?.id === "string" &&
          typeof body?.expiresAt === "number"
        ) {
          const url = buildShortShareUrl(
            window.location.href,
            body.id,
            encrypted.key,
          );
          setShortCache(cacheKey, {
            url,
            expiresAt: body.expiresAt,
            rawBytes: encrypted.rawBytes,
          });
          setShortState({
            status: "ready",
            url,
            expiresAt: body.expiresAt,
            rawBytes: encrypted.rawBytes,
          });
          return;
        }

        const unconfigured =
          res.status === 503 || body?.code === "unconfigured";
        setShortState({
          status: "fallback",
          fallbackReason: unconfigured ? "unconfigured" : "offline",
        });
      } catch (err) {
        if (cancelled || controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        settledWorkspaceRef.current = workspace;
        prevRetryRef.current = retryCount;
        setShortState({ status: "fallback", fallbackReason: "offline" });
      }
    }, delayMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [workspace, mode, title, retryCount]);

  // Compute local `#w=...` URL whenever local mode is selected or short mode fell back.
  useEffect(() => {
    if (!workspace || !showingLocal) return;
    let cancelled = false;
    setCopied(false);
    const shareContent =
      minify && minifiedContent !== null ? minifiedContent : workspace.content;

    encodeWorkspaceShare(
      { name: title, content: shareContent },
      window.location.href,
    )
      .then((res) => {
        if (!cancelled) setLocalResult(res);
      })
      .catch(() => {
        if (!cancelled) {
          setLocalResult({
            ok: false,
            reason: "too-large",
            rawBytes: shareContent.length,
            maxUrlLength: MAX_URL_LENGTH,
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [workspace, showingLocal, title, minify, minifiedContent]);

  const activeUrl =
    mode === "short" && shortState.status === "ready"
      ? shortState.url ?? null
      : showingLocal && localResult?.ok
        ? localResult.url
        : null;

  async function handleCopy() {
    if (!activeUrl) return;
    const ok = await copyText(activeUrl);
    if (ok) {
      setCopied(true);
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
    }
    toast(ok ? "Share link copied" : "Copy failed", {
      kind: ok ? "ok" : "error",
    });
  }

  function handleDownload() {
    if (!active) return;
    const shareContent =
      showingLocal && minify && minifiedContent !== null
        ? minifiedContent
        : active.content;
    const cleaned = (title.trim() || "workspace")
      .replace(/[<>:"/\\|?*\x00-\x1f]+/g, "-")
      .replace(/^-+|-+$/g, "");
    const base = cleaned || "workspace";
    const filename = /\.json$/i.test(base) ? base : `${base}.json`;
    downloadText(filename, shareContent);
    toast(`Downloaded ${filename}`, { kind: "ok" });
  }

  const isShortReady = mode === "short" && shortState.status === "ready";
  const isEmpty =
    (mode === "short" && shortState.status === "empty") ||
    (showingLocal && localResult !== null && !localResult.ok && localResult.reason === "empty");
  const isShortTooLarge = mode === "short" && shortState.status === "too-large";
  const isLocalTooLarge =
    showingLocal && localResult !== null && !localResult.ok && localResult.reason === "too-large";

  return (
    <Dialog
      open={workspace !== null}
      onClose={onClose}
      label="Share workspace"
      placement="center"
      initialFocus={copyBtnRef}
      className="w-full max-w-md rounded-xl border border-border bg-bg-soft p-5 shadow-2xl"
    >
      {active && (
        <div className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Link2
                size={16}
                className="shrink-0 text-accent-fg"
                aria-hidden="true"
              />
              <h2 className="text-base font-semibold text-gray-100">
                Share workspace
              </h2>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-gray-400 transition-colors hover:bg-bg-softer hover:text-gray-200"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>

          <div
            role="tablist"
            aria-label="Share link type"
            className="grid grid-cols-2 gap-1 rounded-md border border-border bg-bg p-0.5"
          >
            {(
              [
                { id: "short", label: "Short link" },
                { id: "local", label: "Local link" },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={mode === tab.id}
                onClick={() => {
                  setCopied(false);
                  setMode(tab.id);
                }}
                className={`rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                  mode === tab.id
                    ? "bg-bg-softer text-gray-100"
                    : "text-gray-400 hover:text-gray-200"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="share-workspace-name" className="label-eyebrow">
              Workspace name
            </label>
            <input
              id="share-workspace-name"
              type="text"
              value={title}
              maxLength={MAX_NAME_LENGTH}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Shared workspace"
              className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-sm text-gray-100 placeholder:text-gray-500 focus:outline-none focus:ring-1 focus:ring-accent"
            />
          </div>

          {showingLocal && minifiedContent !== null && (
            <div className="flex items-center justify-between">
              <Switch
                label="Minify JSON for shorter link"
                checked={minify}
                onChange={setMinify}
              />
            </div>
          )}

          {mode === "short" && shortState.status === "loading" && (
            <div className="flex items-center gap-2 rounded-md border border-border bg-bg px-3 py-2 text-xs text-gray-300">
              <Loader2
                size={14}
                className="shrink-0 animate-spin text-accent-fg"
                aria-hidden="true"
              />
              <span>Creating encrypted short link…</span>
            </div>
          )}

          {mode === "short" && shortState.status === "fallback" && (
            <Banner kind="info">
              <div className="flex flex-1 items-center justify-between gap-2 text-xs">
                <span>
                  {shortState.fallbackReason === "unconfigured"
                    ? "Short links aren't configured on this host — using a local offline link instead."
                    : shortState.fallbackReason === "unsupported"
                      ? "Encrypted short links require HTTPS or localhost — using a local link instead."
                      : "Couldn't reach the shortener (offline or unavailable) — using a local offline link instead."}
                </span>
                {shortState.fallbackReason === "offline" && (
                  <button
                    type="button"
                    onClick={() => setRetryCount((c) => c + 1)}
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-border bg-bg px-2 py-0.5 text-2xs font-medium text-gray-200 hover:bg-bg-softer"
                  >
                    <RefreshCw size={11} aria-hidden="true" />
                    Retry
                  </button>
                )}
              </div>
            </Banner>
          )}

          {isShortReady && shortState.url && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <input
                  readOnly
                  aria-label="Shareable workspace URL"
                  value={shortState.url}
                  onFocus={(e) => e.currentTarget.select()}
                  className="min-w-0 flex-1 rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-gray-200 focus:outline-none focus:ring-1 focus:ring-accent"
                />
                <Button
                  ref={copyBtnRef}
                  variant="primary"
                  onClick={handleCopy}
                >
                  {copied ? <Check size={14} /> : <Copy size={14} />}
                  {copied ? "Copied" : "Copy link"}
                </Button>
              </div>
              <div className="flex items-center justify-between gap-2 text-2xs text-gray-500">
                <span className="tabular-nums">
                  {formatByteSize(shortState.rawBytes ?? 0)} →{" "}
                  {shortState.url.length} chars · Expires in{" "}
                  {Math.max(
                    1,
                    Math.round(
                      ((shortState.expiresAt ?? Date.now()) - Date.now()) /
                        86_400_000,
                    ),
                  )}
                  d
                </span>
                <span className="inline-flex items-center gap-1">
                  <Lock size={11} aria-hidden="true" />
                  E2E encrypted
                </span>
              </div>
            </div>
          )}

          {showingLocal && localResult?.ok && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <input
                  readOnly
                  aria-label="Shareable workspace URL"
                  value={localResult.url}
                  onFocus={(e) => e.currentTarget.select()}
                  className="min-w-0 flex-1 rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-gray-200 focus:outline-none focus:ring-1 focus:ring-accent"
                />
                <Button
                  ref={copyBtnRef}
                  variant="primary"
                  onClick={handleCopy}
                >
                  {copied ? <Check size={14} /> : <Copy size={14} />}
                  {copied ? "Copied" : "Copy link"}
                </Button>
              </div>
              <div className="flex items-center justify-between gap-2 text-2xs text-gray-500">
                <span className="tabular-nums">
                  {formatByteSize(localResult.rawBytes)} →{" "}
                  {localResult.urlLength.toLocaleString()} chars
                </span>
                <span className="inline-flex items-center gap-1">
                  <Lock size={11} aria-hidden="true" />
                  Local link · never uploaded
                </span>
              </div>
            </div>
          )}

          {showingLocal && localResult?.ok && localResult.warning === "long" && (
            <Banner kind="warning">
              <span>
                This link is ~{Math.max(1, Math.round(localResult.urlLength / 1024))} KB. Some chat apps truncate very long URLs
                {minifiedContent !== null && !minify
                  ? " — try enabling Minify above or downloading a .json file."
                  : " — consider downloading a .json file instead."}
              </span>
            </Banner>
          )}

          {isEmpty && (
            <Banner kind="info">
              <span>
                This workspace is empty. Add some JSON or text before generating a share link.
              </span>
            </Banner>
          )}

          {(isShortTooLarge || isLocalTooLarge) && (
            <div className="flex flex-col gap-2.5">
              <Banner kind="error">
                <span>
                  {isShortTooLarge
                    ? `This workspace exceeds the short link size limit (${formatByteSize(shortState.rawBytes ?? 0)}). Download it as a file to share instead.`
                    : localResult && !localResult.ok
                      ? `This workspace exceeds the ${Math.round(localResult.maxUrlLength / 1024)} KB URL limit${
                          localResult.urlLength
                            ? ` (${localResult.urlLength.toLocaleString()} chars encoded)`
                            : ` (${formatByteSize(localResult.rawBytes)})`
                        }. Download it as a file to share instead.`
                      : "This workspace is too large to share as a link."}
                </span>
              </Banner>
              <div className="flex justify-end">
                <Button onClick={handleDownload}>
                  <Download size={14} />
                  Download .json
                </Button>
              </div>
            </div>
          )}

          <p className="flex items-start gap-2 border-t border-border pt-3 text-2xs leading-relaxed text-gray-500">
            <ShieldCheck
              size={13}
              className="mt-0.5 shrink-0 text-gray-400"
              aria-hidden="true"
            />
            <span>
              {isShortReady || (mode === "short" && shortState.status === "loading")
                ? "Encrypted in your browser (AES-256-GCM) before saving. The key stays in the #fragment and never reaches the server."
                : "Encoded locally in the URL #fragment — nothing is ever uploaded. Anyone with the link can read this workspace."}
            </span>
          </p>
        </div>
      )}
    </Dialog>
  );
}
