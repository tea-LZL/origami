import { afterEach, describe, expect, it, vi } from "vitest";
import DOMPurify from "dompurify";
import { acceptedDeferred, allowedLinkHref, sanitizeMessageHtml } from "./messageHtml";

afterEach(() => vi.restoreAllMocks());

describe("sanitizeMessageHtml", () => {
  it("removes active content and blocks remote image requests", () => {
    const result = sanitizeMessageHtml(
      '<script>alert(1)</script><style>body{color:red}</style>'
        + '<img src="https://tracking.example/pixel" />'
        + '<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP" />'
        + '<a href="https://example.org">Read more</a>',
    );

    expect(result.html).not.toContain("script");
    expect(result.html).not.toContain("tracking.example/pixel");
    expect(result.html).toContain("Read more");
    expect(result.blockedResources).toBe(1);
    expect(result.blockedHosts).toEqual(["tracking.example"]);
    expect(result.blockedOrigins).toEqual(["https://tracking.example"]);
    expect(result.srcdoc).toContain("img-src data: cid:");
  });

  it("keeps only absolute openable hrefs so a mail link cannot navigate the app", () => {
    const result = sanitizeMessageHtml(
      '<a href="https://example.org/read">https</a>'
        + '<a href="mailto:team@example.org">mail</a>'
        + '<a href="/app/relative">relative</a>'
        + '<a href="#section">fragment</a>'
        + '<a href="javascript:alert(1)">script</a>',
    );

    expect(result.html).toContain('<a href="https://example.org/read">https</a>');
    expect(result.html).toContain('<a href="mailto:team@example.org">mail</a>');
    expect(result.html).toContain("<a>relative</a>");
    expect(result.html).toContain("<a>fragment</a>");
    expect(result.html).toContain("<a>script</a>");
  });

  it("preserves presentation CSS used by HTML email layouts", () => {
    const result = sanitizeMessageHtml(
      '<style>.preheader{display:none}.copy{color:#333}</style>'
        + '<div class="preheader">Manage your account</div>'
        + '<table style="width:600px;background:#fff"><tr>'
        + '<td class="copy" style="font-size:16px">Message</td></tr></table>',
    );

    expect(result.html).toContain(".preheader{display:none}");
    expect(result.html).toContain('style="width:600px;background:#fff"');
    expect(result.html).toContain('style="font-size:16px"');
  });

  it("blends the email canvas into the app while keeping readable text", () => {
    const result = sanitizeMessageHtml("<p>Message body</p>", { canvasColor: "#101827" });
    const canvas = ":root{background-color:#101827 !important;color-scheme:light}";
    const transparentBody = ":root body{background-color:transparent !important}";

    expect(result.srcdoc).toContain("color:#e8e3d8 !important");
    expect(result.srcdoc).toContain(canvas);
    expect(result.srcdoc).toContain(transparentBody);
    expect(result.srcdoc).not.toContain(
      ":root body > center,:root body > center > table,:root body > table",
    );
    expect(result.srcdoc.lastIndexOf(canvas)).toBeGreaterThan(
      result.srcdoc.indexOf("<p>Message body</p>"),
    );
  });

  it("keeps an opaque sheet with dark text when the mail paints a background", () => {
    const result = sanitizeMessageHtml(
      '<style>body{color:#fff;background:#292929}</style>'
        + '<table style="background:#fff"><tr><td>Your receipt</td></tr></table>',
      { canvasColor: "#101827" },
    );

    expect(result.srcdoc).toContain("background-color:#ffffff !important");
    expect(result.srcdoc).toContain("color:#141d33 !important");
    expect(result.srcdoc).not.toContain("background-color:transparent !important");
    expect(result.srcdoc).not.toContain("#101827");
  });

  it("keeps dark fallback text on a light canvas", () => {
    const result = sanitizeMessageHtml("<p>Message body</p>", { canvasColor: "#ffffff" });

    expect(result.srcdoc).toContain("color:#141d33 !important");
  });

  it("drops provable 1x1 blocked tracking pixels", () => {
    const result = sanitizeMessageHtml(
      '<img src="https://t.example/pixel" width="1" height="1"><p>Body</p>',
    );

    expect(result.blockedResources).toBe(1);
    expect(result.html).not.toContain("<img");
  });

  it("keeps a blocked CSS-sized content image as a placeholder", () => {
    const result = sanitizeMessageHtml('<img class="hero" src="https://cdn.example/hero.png">');

    expect(result.blockedResources).toBe(1);
    expect(result.html).toContain("<img");
    expect(result.html).not.toContain("cdn.example/hero.png");
    expect(result.html).toContain("Remote image blocked");
  });

  it("keeps wide email layouts horizontally reachable instead of clipping them", () => {
    const result = sanitizeMessageHtml(
      '<style>html,body{width:760px;overflow:hidden}</style>'
        + '<table style="width:1200px"><tr><td>Wide content</td></tr></table>',
    );
    const overflowFallback = "overflow-x:auto !important";

    expect(result.srcdoc).toContain('style="width:1200px"');
    expect(result.srcdoc.lastIndexOf(overflowFallback)).toBeGreaterThan(
      result.srcdoc.indexOf("Wide content"),
    );
  });

  it("keeps cid resources available for the future message protocol", () => {
    const result = sanitizeMessageHtml('<img src="cid:logo@example.org" alt="Logo" />');

    expect(result.html).toContain('src="cid:logo@example.org"');
    expect(result.blockedResources).toBe(0);
  });

  it("cid_images_stay_inert", () => {
    const result = sanitizeMessageHtml(
      '<img src="cid:part1@example.org" />'
        + '<img src="file:///etc/passwd" />'
        + '<img src="data:image/png;base64,AAAA" />',
    );

    // cid: stays exactly as-is — never rewritten to a fetchable scheme.
    expect(result.html).toContain('src="cid:part1@example.org"');
    // file: sources are stripped, never served.
    expect(result.html).not.toContain("file://");
    expect(result.html).not.toContain("/etc/passwd");
  });

  it("allows only explicitly permitted origins", () => {
    const result = sanitizeMessageHtml(
      '<img src="https://images.example/photo.png" />'
        + '<img src="https://tracking.example/pixel" />'
        + "<script>alert(1)</script>",
      { allowedOrigins: new Set(["https://images.example"]) },
    );

    expect(result.html).toContain('src="https://images.example/photo.png"');
    expect(result.html).not.toContain("tracking.example/pixel");
    expect(result.html).not.toContain("script");
    expect(result.blockedResources).toBe(1);
    expect(result.blockedOrigins).toEqual(["https://tracking.example"]);
    expect(result.srcdoc).toContain("img-src data: cid: https://images.example");
  });

  it("allows all remote images only for an explicit one-message override", () => {
    const result = sanitizeMessageHtml(
      '<img src="https://images.example/photo.png" /><img src="http://cdn.example/pixel" />',
      { allowRemoteImages: true },
    );

    expect(result.html).toContain('src="https://images.example/photo.png"');
    expect(result.html).toContain('src="http://cdn.example/pixel"');
    expect(result.blockedResources).toBe(0);
    expect(result.srcdoc).toContain("img-src data: cid: http: https:");
  });

  it("reuses sanitized html for the same message and policy", () => {
    const sanitize = vi.spyOn(DOMPurify, "sanitize");
    const html = '<style>body{color:#fff}</style><p>Reopen me</p><img src="https://tracker.example/p.gif">';

    const first = sanitizeMessageHtml(html, {}, "message-reopen");
    const second = sanitizeMessageHtml(html, {}, "message-reopen");

    expect(sanitize).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
    expect(second.blockedResources).toBe(1);
    sanitize.mockRestore();
  });

  it("keeps a separate cache entry per remote-content policy", () => {
    const sanitize = vi.spyOn(DOMPurify, "sanitize");
    const html = '<img src="https://images.example/photo.png">';

    sanitizeMessageHtml(html, {}, "message-policy");
    const allowed = sanitizeMessageHtml(
      html,
      { allowRemoteImages: true },
      "message-policy",
    );

    expect(sanitize).toHaveBeenCalledTimes(2);
    expect(allowed.blockedResources).toBe(0);
    sanitize.mockRestore();
  });

  it("does not cache when no message key is supplied", () => {
    const sanitize = vi.spyOn(DOMPurify, "sanitize");

    sanitizeMessageHtml("<p>uncached</p>");
    sanitizeMessageHtml("<p>uncached</p>");

    expect(sanitize).toHaveBeenCalledTimes(2);
    sanitize.mockRestore();
  });
});

describe("acceptedDeferred", () => {
  it("accepts a deferred result for the message on screen", () => {
    const result = { messageId: "message-1", value: "sanitized" };
    expect(acceptedDeferred(result, "message-1")).toBe(result);
  });

  it("discards a deferred result for a previous message", () => {
    const result = { messageId: "message-1", value: "sanitized" };
    expect(acceptedDeferred(result, "message-2")).toBeNull();
  });

  it("returns null without a deferred result or a current message", () => {
    expect(acceptedDeferred(null, "message-1")).toBeNull();
    expect(acceptedDeferred({ messageId: "message-1", value: "sanitized" }, null)).toBeNull();
  });
});

describe("allowedLinkHref", () => {
  it("rejects_javascript_links", () => {
    expect(allowedLinkHref("javascript:alert(1)")).toBeNull();
    expect(allowedLinkHref("JaVaScRiPt:alert(1)")).toBeNull();
    expect(allowedLinkHref("java\tscript:alert(1)")).toBeNull();
    expect(allowedLinkHref("java\nscript:alert(1)")).toBeNull();
    expect(allowedLinkHref("  javascript:alert(1)")).toBeNull();
  });

  it("rejects_file_links", () => {
    expect(allowedLinkHref("file:///etc/passwd")).toBeNull();
    expect(allowedLinkHref("FILE:///etc/passwd")).toBeNull();
  });

  it("rejects_data_links", () => {
    expect(allowedLinkHref("data:text/html,<script>alert(1)</script>")).toBeNull();
  });

  it("rejects_vbscript_and_custom_schemes", () => {
    expect(allowedLinkHref("vbscript:msgbox(1)")).toBeNull();
    expect(allowedLinkHref("chrome://settings")).toBeNull();
    expect(allowedLinkHref("about:blank")).toBeNull();
    expect(allowedLinkHref("ftp://example.org/x")).toBeNull();
  });

  it("allows_http_https_mailto", () => {
    expect(allowedLinkHref("https://example.org/x")).toBe("https://example.org/x");
    expect(allowedLinkHref("http://example.org")).toBe("http://example.org/");
    expect(allowedLinkHref("mailto:a@example.org")).toBe("mailto:a@example.org");
  });
});
