import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RichText } from "@/components/rich-text";
import { internalPath, webUrl } from "@/lib/links";

const render = (text: string) => renderToStaticMarkup(createElement(RichText, { text, claimCount: 0 }));

describe("RichText with untrusted text", () => {
  it("never emits markup from the text", () => {
    const html = render('<img src=x onerror=alert(1)> **<script>alert(1)</script>**\n\n## <b onclick="x">');
    expect(html).not.toMatch(/<(img|script|b)\b/);
    expect(html).toContain("&lt;script&gt;");
  });

  it("links only inside the site; another address is shown as text", () => {
    for (const href of ["https://evil.example/x", "//evil.example", "/\\evil.example", "/x/..//evil.example", "javascript:alert(1)", "data:text/html,x"]) {
      expect(render(`[дело](${href})`), href).not.toContain("<a ");
    }
    expect(render("[дело](https://evil.example/x)")).toContain("дело (https://evil.example/x)");
    expect(render("[1](/cases/abc?o=1&l=2#quote)")).toContain('href="/cases/abc?o=1&amp;l=2#quote"');
    expect(render("[1](/cases/abc?o=1&l=2#quote)")).toContain('data-footnote="1"');
    expect(render("[Суд](/cases/abc)")).toContain('href="/cases/abc"');
  });
});

describe("link helpers", () => {
  it("internalPath", () => {
    expect(internalPath("/cases?q=1#a")).toBe("/cases?q=1#a");
    for (const bad of ["", "cases", "//evil.example", "/\\evil.example", "/\t/evil.example", "https://evil.example", "/a/..//evil.example"]) expect(internalPath(bad), bad).toBeNull();
  });
  it("webUrl", () => {
    expect(webUrl("https://sudact.ru/x")).toBe("https://sudact.ru/x");
    for (const bad of [null, "", "javascript:alert(1)", "/x"]) expect(webUrl(bad)).toBeNull();
  });
});
