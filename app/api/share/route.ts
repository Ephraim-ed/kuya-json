import { NextResponse } from "next/server";
import {
  ShareStoreError,
  createShortShare,
  isValidEncryptedBlob,
} from "@/lib/share-store";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid request body." },
      { status: 400, headers: NO_STORE },
    );
  }

  const data =
    body && typeof body === "object"
      ? (body as Record<string, unknown>).data
      : undefined;

  if (!isValidEncryptedBlob(data)) {
    return NextResponse.json(
      { error: "Invalid encrypted workspace payload." },
      { status: 400, headers: NO_STORE },
    );
  }

  try {
    const { id, expiresAt } = await createShortShare(data);
    return NextResponse.json(
      { id, expiresAt },
      { status: 201, headers: NO_STORE },
    );
  } catch (err) {
    if (err instanceof ShareStoreError) {
      const status = err.code === "unconfigured" ? 503 : 502;
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status, headers: NO_STORE },
      );
    }
    return NextResponse.json(
      { error: "Failed to store short link.", code: "unavailable" },
      { status: 502, headers: NO_STORE },
    );
  }
}
