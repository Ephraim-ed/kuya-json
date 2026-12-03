"use client";

import { useEffect } from "react";
import KuyaLogo from "@/components/KuyaLogo";
import { extractShortKeyFromHash } from "@/lib/share";

/**
 * Client-side handoff from `/s/<id>#<key>` to `/#s=<id>.<key>` so the
 * decryption key stays strictly inside the URL fragment and never hits a server.
 */
export default function ShortLinkLoader({ id }: { id: string }) {
  useEffect(() => {
    const key = extractShortKeyFromHash(window.location.hash);
    window.location.replace(
      `/#s=${encodeURIComponent(id)}.${encodeURIComponent(key)}`,
    );
  }, [id]);

  return (
    <div className="flex h-screen flex-col items-center justify-center gap-3 bg-bg text-gray-200">
      <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-accent text-white shadow-sm">
        <KuyaLogo size={24} />
      </span>
      <p className="text-sm text-gray-400">Opening shared workspace…</p>
    </div>
  );
}
