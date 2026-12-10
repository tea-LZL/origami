/**
 * Build the quoted body for an HTML reply.
 *
 * Reuses the forward sanitizer so the original formatting survives (and
 * `cid:` images are inlined) without leaking scripts, styles, hidden
 * preheaders, or unresolved `cid:` sources into the composer. Falls back to
 * the plain-text body when the message has no usable HTML.
 */

import type { MessageDto } from "./api";
import { formatMessageDate } from "./formatDate";
import { buildHtmlBody, type AttachmentFetcher } from "./forward";

export interface ReplyQuote {
  html: string;
  /** Inline parts that could not be fetched or inlined. */
  skipped: number;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export async function buildReplyQuote(
  message: MessageDto,
  fetchAttachment: AttachmentFetcher,
): Promise<ReplyQuote> {
  const author =
    message.envelope.from[0]?.name
    || message.envelope.from[0]?.addr
    || "the sender";
  const when = formatMessageDate(message.envelope.date) || "an earlier date";
  const attribution = `<p class="origami-quote-attr">${escapeHtml(
    `On ${when}, ${author} wrote:`,
  )}</p>`;

  let skipped = 0;
  if (message.html?.trim()) {
    const built = await buildHtmlBody(message, fetchAttachment, { allowRemoteImages: false });
    skipped = built.skipped;
    if (built.body.trim()) {
      return {
        html: `<p></p>${attribution}<blockquote class="origami-quote">${built.body}</blockquote>`,
        skipped,
      };
    }
  }

  const quoted = escapeHtml(message.text ?? message.envelope.subject).replaceAll("\n", "<br>");
  return {
    html: `<p></p>${attribution}<blockquote class="origami-quote"><p>${quoted}</p></blockquote>`,
    skipped,
  };
}
