/** Links from untrusted data: the model's answer, texts and metadata of decisions, the ?next= parameter. */

const BASE = "http://internal.invalid";

/** Normalized path inside the site, or null for anything else (other hosts, `//host`, `/\host`, javascript:). */
export function internalPath(href: string): string | null {
  if (!href.startsWith("/")) return null;
  try {
    const u = new URL(href, BASE);
    const path = u.pathname + u.search + u.hash;
    // "/x/..//host" normalizes to "//host", which a browser reads as another site
    return u.origin === BASE && !path.startsWith("//") ? path : null;
  } catch {
    return null;
  }
}

/** The URL if it is http(s), otherwise null. */
export function webUrl(href: string | null | undefined): string | null {
  try {
    return href && /^https?:$/.test(new URL(href).protocol) ? href : null;
  } catch {
    return null;
  }
}
