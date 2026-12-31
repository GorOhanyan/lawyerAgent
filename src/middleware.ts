import { NextResponse, type NextRequest } from "next/server";
import { checkAccess, denyAccess, passwordRequired } from "@/app/_lib/access";
import { jsonError } from "@/app/_lib/http";

export const config = {
  runtime: "nodejs",
  // Everything except the public build assets.
  matcher: ["/((?!_next/static/).*)"],
};

const dev = process.env.NODE_ENV === "development";

/** Scripts run only with the nonce of this response. React writes inline style attributes, hence 'unsafe-inline' for styles. */
function contentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'self'",
    // eval and websockets: React Refresh of the dev server
    `script-src 'self' 'nonce-${nonce}'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self'${dev ? " ws: wss:" : ""}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    // the dev preview may live in a frame
    ...(dev ? [] : ["frame-ancestors 'none'"]),
  ].join("; ");
}

let warned = false;
function warnIfOpen(): void {
  if (warned || dev || passwordRequired()) return;
  warned = true;
  console.warn("APP_PASSWORD is not set: anyone who can open this address can ask paid questions. Set it before publishing the site.");
}

export function middleware(req: NextRequest): Response {
  warnIfOpen();
  const { pathname, search } = req.nextUrl;

  if (pathname === "/api" || pathname.startsWith("/api/")) {
    if (pathname === "/api/health") return NextResponse.next();
    // A page of another site must not spend money through the visitor's browser (matters most without a password).
    const from = req.headers.get("sec-fetch-site");
    if (req.method !== "GET" && req.method !== "HEAD" && from && from !== "same-origin" && from !== "none") {
      return jsonError(403, "cross_site", "Запрос с другого сайта отклонён.");
    }
    return denyAccess(req.headers) ?? NextResponse.next();
  }

  if (pathname !== "/login" && checkAccess(req.headers) !== "ok") {
    const url = req.nextUrl.clone();
    url.pathname = "/login";
    url.search = "";
    if (pathname !== "/") url.searchParams.set("next", pathname + search);
    return NextResponse.redirect(url, 303);
  }

  const csp = contentSecurityPolicy(Buffer.from(crypto.randomUUID()).toString("base64"));
  const headers = new Headers(req.headers);
  headers.set("content-security-policy", csp); // Next.js takes the nonce for its own scripts from here
  const res = NextResponse.next({ request: { headers } });
  res.headers.set("content-security-policy", csp);
  return res;
}
