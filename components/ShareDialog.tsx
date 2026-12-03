"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Download, Link2, Lock, ShieldCheck, X } from "lucide-react";
import { Dialog } from "./ui/dialog";
import { Banner, Button, Switch, useToast } from "./ui";
import { copyText } from "@/lib/clipboard";
import { downloadText } from "@/lib/download";
import { hasComments } from "@/lib/json/comments";
import {
  MAX_NAME_LENGTH,
  MAX_URL_LENGTH,
  encodeWorkspaceShare,
  formatByteSize,
  type EncodeShareResult,
  type ShareableWorkspace,
} from "@/lib/share";

interface Props {
  workspace: ShareableWorkspace | null;
  onClose: () => void;
}

/** Modal that encodes a single workspace into a privacy-first `#w=...` share link. */
export default function ShareDialog({ workspace, onClose }: Props) {
  const toast = useToast();
  const shownRef = useRef<ShareableWorkspace | null>(null);
  if (workspace) shownRef.current = workspace;
  const active = workspace ?? shownRef.current;

  const [title, setTitle] = useState("");
  const [minify, setMinify] = useState(false);
  const [result, setResult] = useState<EncodeShareResult | null>(null);
  const [copied, setCopied] = useState(false);

  const copyBtnRef = useRef<HTMLButtonElement>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => window.clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    if (!workspace) return;
    setTitle(workspace.name);
    setMinify(false);
    setCopied(false);
    setResult(null);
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

  useEffect(() => {
    if (!workspace) return;
    let cancelled = false;
    setCopied(false);
    const shareContent =
      minify && minifiedContent !== null ? minifiedContent : workspace.content;

    encodeWorkspaceShare(
      { name: title, content: shareContent },
      window.location.href,
    )
      .then((res) => {
        if (!cancelled) setResult(res);
      })
      .catch(() => {
        if (!cancelled) {
          setResult({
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
  }, [workspace, title, minify, minifiedContent]);

  async function handleCopy() {
    if (!result?.ok) return;
    const ok = await copyText(result.url);
    if (ok) {
      setCopied(true);
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
    }
    toast(ok ? "Share link copied" : "Copy failed", { kind: ok ? "ok" : "error" });
  }

  function handleDownload() {
    if (!active) return;
    const shareContent =
      minify && minifiedContent !== null ? minifiedContent : active.content;
    const cleaned = (title.trim() || "workspace")
      .replace(/[<>:"/\\|?*\x00-\x1f]+/g, "-")
      .replace(/^-+|-+$/g, "");
    const base = cleaned || "workspace";
    const filename = /\.json$/i.test(base) ? base : `${base}.json`;
    downloadText(filename, shareContent);
    toast(`Downloaded ${filename}`, { kind: "ok" });
  }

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
              <Link2 size={16} className="shrink-0 text-accent-fg" aria-hidden="true" />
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

          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="share-workspace-name"
              className="label-eyebrow"
            >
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

          {minifiedContent !== null && (
            <div className="flex items-center justify-between">
              <Switch
                label="Minify JSON for shorter link"
                checked={minify}
                onChange={setMinify}
              />
            </div>
          )}

          {result?.ok && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <input
                  readOnly
                  aria-label="Shareable workspace URL"
                  value={result.url}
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
                  {formatByteSize(result.rawBytes)} → {result.urlLength.toLocaleString()} chars
                </span>
                <span className="inline-flex items-center gap-1">
                  <Lock size={11} aria-hidden="true" />
                  Local link · never uploaded
                </span>
              </div>
            </div>
          )}

          {result?.ok && result.warning === "long" && (
            <Banner kind="warning">
              <span>
                This link is ~{Math.max(1, Math.round(result.urlLength / 1024))} KB. Some chat apps truncate very long URLs
                {minifiedContent !== null && !minify
                  ? " — try enabling Minify above or downloading a .json file."
                  : " — consider downloading a .json file instead."}
              </span>
            </Banner>
          )}

          {result && !result.ok && result.reason === "empty" && (
            <Banner kind="info">
              <span>
                This workspace is empty. Add some JSON or text before generating a share link.
              </span>
            </Banner>
          )}

          {result && !result.ok && result.reason === "too-large" && (
            <div className="flex flex-col gap-2.5">
              <Banner kind="error">
                <span>
                  This workspace exceeds the {Math.round(result.maxUrlLength / 1024)} KB URL limit
                  {result.urlLength
                    ? ` (${result.urlLength.toLocaleString()} chars encoded)`
                    : ` (${formatByteSize(result.rawBytes)})`}
                  . Download it as a file to share instead.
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
            <ShieldCheck size={13} className="mt-0.5 shrink-0 text-gray-400" aria-hidden="true" />
            <span>
              Encoded locally in the URL #fragment — nothing is ever uploaded. Anyone with the link can read this workspace.
            </span>
          </p>
        </div>
      )}
    </Dialog>
  );
}
