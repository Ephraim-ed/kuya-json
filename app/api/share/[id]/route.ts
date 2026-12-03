import { NextResponse } from "next/server";
import {
  ShareStoreError,
  getShortShare,
  isValidShareId,
} from "@/lib/share-store";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  if (!isValidShareId(id)) {
    return NextResponse.json(
      { error: "Invalid share link ID." },
      { status: 400, headers: NO_STORE },
    );
  }

  try {
    const record = await getShortShare(id);
    if (!record) {
      return NextResponse.json(
        { error: "This shared link has expired or does not exist." },
        { status: 404, headers: NO_STORE },
      );
    }
    return NextResponse.json(
      { data: record.data },
      { status: 200, headers: NO_STORE },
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
      { error: "Failed to read short link.", code: "unavailable" },
      { status: 502, headers: NO_STORE },
    );
  }
}
