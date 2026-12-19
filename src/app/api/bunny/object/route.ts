import { NextRequest, NextResponse } from "next/server";
import { invalidateStats } from "@/lib/statsCache";
import { bunnyMode, bunnyStorageUrl, getBunnyZone, verifySignedBunnyUrl } from "@/lib/bunny";

export const dynamic = "force-dynamic";

// Sandbox any rendered file so an uploaded HTML/SVG opened via a signed link
// cannot execute scripts on Brimfall's origin.
const SANDBOX_CSP = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";

function checkSigned(req: NextRequest, method: "GET" | "PUT") {
  if (!bunnyMode()) return null;
  const q = req.nextUrl.searchParams;
  const bucket = q.get("bucket") ?? "";
  const key = q.get("key") ?? "";
  const exp = Number(q.get("exp") ?? "0");
  const sig = q.get("sig") ?? "";
  const download = q.get("dl") === "1";
  const contentType = q.get("ct") ?? undefined;
  const ok = verifySignedBunnyUrl({ method, bucket, key, exp, download, contentType }, sig);
  if (!ok) return null;
  return { zone: getBunnyZone(bucket), bucket, key, download, contentType };
}

async function handleRead(req: NextRequest, headOnly: boolean) {
  const auth = checkSigned(req, "GET");
  if (!auth) return NextResponse.json({ error: "Invalid or expired signed URL" }, { status: 403 });

  const upstreamHeaders = new Headers({ AccessKey: auth.zone.password });
  const range = req.headers.get("range");
  if (range) upstreamHeaders.set("Range", range);

  const upstream = await fetch(bunnyStorageUrl(auth.zone, auth.key), {
    method: headOnly ? "HEAD" : "GET",
    headers: upstreamHeaders,
    cache: "no-store",
  });

  if (!upstream.ok && upstream.status !== 206) {
    if (upstream.body) upstream.body.cancel().catch(() => {});
    return NextResponse.json({ error: `Storage answered ${upstream.status}` }, { status: upstream.status });
  }

  const headers = new Headers();
  for (const h of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
    const v = upstream.headers.get(h);
    if (v) headers.set(h, v);
  }
  headers.set("Content-Security-Policy", SANDBOX_CSP);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Cache-Control", "private, max-age=60");
  if (auth.download) {
    const name = auth.key.split("/").pop() || "file";
    headers.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
  }

  return new NextResponse(headOnly ? null : upstream.body, {
    status: upstream.status,
    headers,
  });
}

export async function GET(req: NextRequest) {
  return handleRead(req, false);
}

export async function HEAD(req: NextRequest) {
  return handleRead(req, true);
}

export async function PUT(req: NextRequest) {
  const auth = checkSigned(req, "PUT");
  if (!auth) return NextResponse.json({ error: "Invalid or expired upload URL" }, { status: 403 });

  const ct = auth.contentType || req.headers.get("content-type") || "application/octet-stream";
  const upstreamHeaders = new Headers({
    AccessKey: auth.zone.password,
    "Content-Type": ct,
  });
  const cl = req.headers.get("content-length");
  if (cl) upstreamHeaders.set("Content-Length", cl);

  const upstream = await fetch(bunnyStorageUrl(auth.zone, auth.key), {
    method: "PUT",
    headers: upstreamHeaders,
    body: req.body,
    // @ts-expect-error Node fetch streaming request body
    duplex: "half",
    cache: "no-store",
  });

  if (!upstream.ok) {
    const detail = (await upstream.text().catch(() => "")).slice(0, 200);
    return NextResponse.json({ error: detail || `Upload failed (${upstream.status})` }, { status: upstream.status });
  }
  if (upstream.body) upstream.body.cancel().catch(() => {});
  invalidateStats(auth.bucket);
  const res = NextResponse.json({ ok: true });
  const etag = upstream.headers.get("etag");
  if (etag) res.headers.set("ETag", etag);
  return res;
}
