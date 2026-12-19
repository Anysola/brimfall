import type { NextRequest } from "next/server";

const SAFE_METHODS = ["GET", "HEAD", "OPTIONS"];

/**
 * CSRF guard for state-changing requests. SameSite=Lax does not stop same-site
 * origins (e.g. HTML served from cdn.<your-domain>), so only same-origin requests pass.
 */
export function crossSite(req: NextRequest): boolean {
  if (SAFE_METHODS.includes(req.method)) return false;
  const site = req.headers.get("sec-fetch-site");
  if (site) return site !== "same-origin";
  // Older browsers: compare Origin with the host the browser used.
  const origin = req.headers.get("origin");
  if (!origin) return false; // not a browser request
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  try {
    return new URL(origin).host !== host;
  } catch {
    return true;
  }
}
