import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, verifySession } from "@/lib/auth";
import { crossSite } from "@/lib/csrf";

const PUBLIC = ["/login", "/api/auth/login", "/api/health", "/icon.svg", "/logo.svg"];

export function proxy(req: NextRequest) {
  const { pathname, search } = req.nextUrl;
  if (crossSite(req)) return NextResponse.json({ error: "Cross-site request blocked" }, { status: 403 });
  if (PUBLIC.includes(pathname) || pathname.startsWith("/fonts/")) return NextResponse.next();

  if (verifySession(req.cookies.get(SESSION_COOKIE)?.value)) return NextResponse.next();

  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const url = req.nextUrl.clone();
  url.pathname = "/login";
  url.search = pathname === "/" ? "" : `?next=${encodeURIComponent(pathname + search)}`;
  return NextResponse.redirect(url);
}

// /api/bunny/object is left out: running the proxy would make Next buffer the
// request body (10 MB cap) before the route sees it. The route checks its own
// signature and CSRF (src/lib/csrf.ts).
export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|api/bunny/object$).*)"],
};
