import { describe, expect, it } from "vitest";

import type { MessageDto } from "./api";
import { buildReplyQuote } from "./reply";

function message(overrides: Partial<MessageDto> = {}): MessageDto {
  return {
    envelope: {
      id: "m1",
      mailboxId: "folder-1",
      subject: "Original subject",
      from: [{ name: "Alice", addr: "alice@example.org" }],
      to: [{ name: null, addr: "me@example.org" }],
      date: "Fri, 18 Sep 2026 09:52:41 +0000",
      flags: ["Seen"],
      hasAttachment: false,
      size: 2048,
      serverUid: 5,
      messageId: "<original@example.org>",
      threadId: null,
      keywords: [],
      sources: [{ mailboxId: "folder-1", serverUid: 5 }],
    },
    text: "Hello",
    html: "<p>Hello <b>bold</b></p>",
    headers: {
      cc: [],
      replyTo: [],
      sender: [],
      messageId: "<original@example.org>",
      inReplyTo: [],
      references: [],
      listUnsubscribe: [],
      authenticationResults: null,
    },
    attachments: [],
    parts: [],
    parseWarnings: [],
    verificationCode: null,
    ...overrides,
  };
}

describe("buildReplyQuote", () => {
  it("keeps the original HTML formatting inside the quote", async () => {
    const { html } = await buildReplyQuote(message(), async () => "");
    expect(html).toContain("On ");
    expect(html).toContain("Alice wrote:");
    expect(html).toContain('<blockquote class="origami-quote">');
    expect(html).toContain("<b>bold</b>");
  });

  it("strips scripts, styles, and hidden scaffolding", async () => {
    const { html } = await buildReplyQuote(
      message({
        html: '<style>.x{}</style><p>Body</p><script>alert(1)</script><div hidden>secret</div>',
      }),
      async () => "",
    );
    expect(html).toContain("Body");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<style");
    expect(html).not.toContain("secret");
  });

  it("inlines cid images via the attachment fetcher", async () => {
    const { html, skipped } = await buildReplyQuote(
      message({
        html: '<p>Body <img src="cid:logo@example.com"></p>',
        attachments: [{
          index: 0,
          partPath: "1.1",
          name: "logo.png",
          mime: "image/png",
          size: 10,
          inline: true,
          cid: "logo@example.com",
        }],
      }),
      async () => "aGVsbG8=",
    );
    expect(html).toContain('src="data:image/png;base64,aGVsbG8="');
    expect(skipped).toBe(0);
  });

  it("drops cid images it cannot fetch and reports them", async () => {
    const { html, skipped } = await buildReplyQuote(
      message({
        html: '<p>Body <img src="cid:missing@example.com"></p>',
        attachments: [{
          index: 0,
          partPath: "1.1",
          name: "logo.png",
          mime: "image/png",
          size: 10,
          inline: true,
          cid: "missing@example.com",
        }],
      }),
      async () => {
        throw new Error("offline");
      },
    );
    expect(html).not.toContain("cid:");
    expect(skipped).toBe(1);
  });

  it("falls back to the plain-text body when HTML is unavailable", async () => {
    const { html } = await buildReplyQuote(
      message({ html: null, text: "Line one\nLine <two>" }),
      async () => "",
    );
    expect(html).toContain("Line one<br>Line &lt;two&gt;");
  });

  it("keeps remote images inert in the quote", async () => {
    const { html } = await buildReplyQuote(
      message({
        html: '<p>Body</p><img src="https://tracker.example/pixel" width="1" height="1">',
      }),
      async () => "",
    );
    expect(html).not.toContain("tracker.example");
    expect(html).toContain("Body");
  });

  it("escapes the sender name in the attribution", async () => {
    const original = message();
    const { html } = await buildReplyQuote(
      message({
        envelope: {
          ...original.envelope,
          from: [{ name: '<img src=x onerror=alert(1)>', addr: "evil@example.org" }],
        },
      }),
      async () => "",
    );
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("falls back to the address when the sender name is empty", async () => {
    const original = message();
    const { html } = await buildReplyQuote(
      message({
        envelope: { ...original.envelope, from: [{ name: "", addr: "alice@example.org" }] },
      }),
      async () => "",
    );
    expect(html).toContain("alice@example.org wrote:");
  });

  it("keeps the skipped count when the HTML body disappears", async () => {
    const { html, skipped } = await buildReplyQuote(
      message({
        html: '<img src="cid:missing@example.com">',
        attachments: [{
          index: 0,
          partPath: "1.1",
          name: "logo.png",
          mime: "image/png",
          size: 10,
          inline: true,
          cid: "missing@example.com",
        }],
      }),
      async () => {
        throw new Error("offline");
      },
    );
    expect(html).not.toContain("<img");
    expect(skipped).toBe(1);
  });
});
