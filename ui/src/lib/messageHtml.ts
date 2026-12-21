import DOMPurify from "dompurify";

export interface SanitizedMessageHtml {
  html: string;
  srcdoc: string;
  blockedResources: number;
  blockedHosts: string[];
  blockedOrigins: string[];
}

export interface MessageHtmlPolicy {
  allowRemoteImages?: boolean;
  allowedOrigins?: ReadonlySet<string>;
  /** App background painted behind transparent email regions. */
  canvasColor?: string;
}

const sanitizationOptions = {
  USE_PROFILES: { html: true },
  // Style blocks are preserved for newsletter layout. Their text is escaped
  // below before it reaches the sandboxed document; CSS resources remain
  // bound by the generated CSP.
  FORBID_TAGS: [
    "audio",
    "base",
    "button",
    "embed",
    "form",
    "iframe",
    "input",
    "link",
    "meta",
    "object",
    "script",
    "select",
    "textarea",
    "video",
  ],
  FORBID_ATTR: [
    "action",
    "formaction",
    "ping",
    "poster",
    "srcset",
  ],
  ALLOW_DATA_ATTR: false,
  ALLOW_UNKNOWN_PROTOCOLS: false,
};

const SANITIZED_CACHE_ENTRIES = 12;
const SANITIZED_CACHE_BYTES = 16 * 1024 * 1024;
/**
 * HTML larger than this is sanitized after the first paint: parsing and
 * purifying hundreds of kilobytes would otherwise block the click that
 * selected the message.
 */
export const SANITIZE_DEFER_BYTES = 200 * 1024;

/**
 * A deferred sanitize result may only be shown when it still belongs to the
 * message on screen; a slow result for a previous selection is discarded.
 */
export function acceptedDeferred<T extends { messageId: string }>(
  result: T | null,
  currentMessageId: string | null,
): T | null {
  return result?.messageId === currentMessageId ? result : null;
}

const sanitizedCache = new Map<string, { value: SanitizedMessageHtml; bytes: number }>();
let sanitizedCacheBytes = 0;

function policyFingerprint(policy: MessageHtmlPolicy): string {
  const origins = [...(policy.allowedOrigins ?? [])].sort();
  return `${policy.allowRemoteImages ? "remote" : "blocked"}|${origins.join("\u0000")}|${safeCanvasColor(policy.canvasColor)}`;
}

/** Only a literal CSS color reaches the srcdoc; anything else falls back. */
function safeCanvasColor(value: string | undefined): string {
  const candidate = value?.trim() ?? "";
  return /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%deg]+\))$/i.test(candidate)
    ? candidate
    : "#ffffff";
}

/** Fallback text that stays readable on the resolved canvas. */
function canvasTextColor(canvas: string): string {
  const luminance = colorLuminance(canvas);
  return luminance !== null && luminance > 0.5 ? "#141d33" : "#e8e3d8";
}

function colorLuminance(color: string): number | null {
  const rgb = parseRgb(color);
  if (!rgb) return null;
  const [r, g, b] = rgb.map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function parseRgb(color: string): [number, number, number] | null {
  const value = color.trim();
  const hex = /^#([0-9a-f]{3,8})$/i.exec(value);
  if (hex) {
    let digits = hex[1];
    if (digits.length === 3 || digits.length === 4) {
      digits = [...digits].map((digit) => digit + digit).join("");
    }
    if (digits.length !== 6 && digits.length !== 8) return null;
    return [
      parseInt(digits.slice(0, 2), 16),
      parseInt(digits.slice(2, 4), 16),
      parseInt(digits.slice(4, 6), 16),
    ];
  }
  const rgb = /^rgba?\(([^)]+)\)$/i.exec(value);
  if (rgb) {
    const parts = rgb[1].split(/[\s,/]+/).filter(Boolean).slice(0, 3);
    const channels = parts.map((part) =>
      part.endsWith("%") ? Math.round(Number.parseFloat(part) * 2.55) : Number.parseFloat(part)
    );
    if (channels.length === 3 && channels.every(Number.isFinite)) {
      return [channels[0], channels[1], channels[2]];
    }
  }
  const hsl = /^hsla?\(([^)]+)\)$/i.exec(value);
  if (hsl) {
    const [hue, saturation, lightness] = hsl[1]
      .split(/[\s,/]+/)
      .filter(Boolean)
      .map(Number.parseFloat);
    if ([hue, saturation, lightness].every(Number.isFinite)) {
      return hslToRgb(hue, saturation / 100, lightness / 100);
    }
  }
  return null;
}

function hslToRgb(hue: number, saturation: number, lightness: number): [number, number, number] {
  const h = (((hue % 360) + 360) % 360) / 360;
  const s = Math.min(Math.max(saturation, 0), 1);
  const l = Math.min(Math.max(lightness, 0), 1);
  if (s === 0) {
    const channel = Math.round(l * 255);
    return [channel, channel, channel];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const channel = (t: number) => {
    let value = t;
    if (value < 0) value += 1;
    if (value > 1) value -= 1;
    if (value < 1 / 6) return p + (q - p) * 6 * value;
    if (value < 1 / 2) return q;
    if (value < 2 / 3) return p + (q - p) * (2 / 3 - value) * 6;
    return p;
  };
  return [
    Math.round(channel(h + 1 / 3) * 255),
    Math.round(channel(h) * 255),
    Math.round(channel(h - 1 / 3) * 255),
  ];
}

/** Whether the message paints any of its own page/card background. */
function hasAuthoredBackground(root: ParentNode): boolean {
  if (root.querySelector("[bgcolor], [background]")) return true;
  for (const node of root.querySelectorAll<HTMLElement>("[style]")) {
    if (/(?:^|;)\s*background(?:-color|-image)?\s*:/i.test(node.getAttribute("style") ?? "")) {
      return true;
    }
  }
  for (const style of root.querySelectorAll("style")) {
    if (/background(?:-color|-image)?\s*:/i.test(style.textContent ?? "")) return true;
  }
  return false;
}

/** Beacons are explicitly 1x1; CSS-sized content must keep its placeholder. */
function isTrackingPixel(image: HTMLImageElement): boolean {
  const width = image.getAttribute("width")?.trim().toLowerCase();
  const height = image.getAttribute("height")?.trim().toLowerCase();
  if (width === "1" && height === "1") return true;
  const style = image.getAttribute("style")?.toLowerCase() ?? "";
  const hasOnePixel = (property: "width" | "height") =>
    new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*1px\\s*(?:;|$)`).test(style);
  return hasOnePixel("width") && hasOnePixel("height");
}

function sanitizedCacheKey(
  key: string,
  policy: MessageHtmlPolicy,
  rawLength: number,
): string {
  return `${key}\u0000${policyFingerprint(policy)}\u0000${rawLength}`;
}

function cachedSanitized(
  key: string | undefined,
  policy: MessageHtmlPolicy,
  rawLength: number,
): SanitizedMessageHtml | null {
  if (!key) return null;
  const cacheKey = sanitizedCacheKey(key, policy, rawLength);
  const entry = sanitizedCache.get(cacheKey);
  if (!entry) return null;
  // Refresh recency.
  sanitizedCache.delete(cacheKey);
  sanitizedCache.set(cacheKey, entry);
  return entry.value;
}

function storeSanitized(
  key: string | undefined,
  policy: MessageHtmlPolicy,
  rawLength: number,
  value: SanitizedMessageHtml,
): void {
  if (!key) return;
  const cacheKey = sanitizedCacheKey(key, policy, rawLength);
  const bytes = value.html.length + value.srcdoc.length;
  const previous = sanitizedCache.get(cacheKey);
  if (previous) sanitizedCacheBytes -= previous.bytes;
  sanitizedCache.set(cacheKey, { value, bytes });
  sanitizedCacheBytes += bytes;
  while (
    sanitizedCache.size > 1
    && (sanitizedCache.size > SANITIZED_CACHE_ENTRIES || sanitizedCacheBytes > SANITIZED_CACHE_BYTES)
  ) {
    const oldest = sanitizedCache.keys().next().value;
    if (oldest === undefined) break;
    const removed = sanitizedCache.get(oldest);
    sanitizedCache.delete(oldest);
    sanitizedCacheBytes -= removed?.bytes ?? 0;
  }
}

/** Sanitize mail HTML and remove network-backed image resources by default. */
export function sanitizeMessageHtml(
  raw: string,
  policy: MessageHtmlPolicy = {},
  cacheKey?: string,
): SanitizedMessageHtml {
  const cached = cachedSanitized(cacheKey, policy, raw.length);
  if (cached) return cached;

  // Extract style blocks before sanitizing; they are re-inserted at the top
  // with escaped closing tags. Everything else is sanitized in one DOM pass.
  const source = new DOMParser().parseFromString(raw, "text/html");
  const styleBlocks = [...source.querySelectorAll("style")].map((style) => ({
    css: protectStyleText(style.textContent ?? ""),
    media: style.getAttribute("media"),
  }));
  for (const style of source.querySelectorAll("style")) style.remove();

  const fragment = DOMPurify.sanitize(source.body.innerHTML, {
    ...sanitizationOptions,
    RETURN_DOM: true,
  });
  if (!fragment) {
    // DOMPurify returns null only when the input cannot be parsed; render an
    // empty, fully sandboxed document instead of touching a null node.
    return {
      html: "",
      srcdoc: emailDocument(
        "",
        new Set(["data:", "cid:"]),
        safeCanvasColor(policy.canvasColor),
        true,
      ),
      blockedResources: 0,
      blockedHosts: [],
      blockedOrigins: [],
    };
  }
  const document = window.document.implementation.createHTMLDocument("");
  const container = document.createElement("div");
  container.appendChild(fragment);

  for (const styleBlock of styleBlocks.reverse()) {
    const style = document.createElement("style");
    if (styleBlock.media) style.setAttribute("media", styleBlock.media);
    style.textContent = styleBlock.css;
    container.prepend(style);
  }

  const blockedHosts = new Set<string>();
  const blockedOrigins = new Set<string>();
  const imageSources = new Set(["data:", "cid:"]);
  if (policy.allowRemoteImages) {
    imageSources.add("http:");
    imageSources.add("https:");
  }
  let blockedResources = 0;

  for (const image of container.querySelectorAll<HTMLImageElement>("img[src]")) {
    const source = image.getAttribute("src");
    if (!source) continue;
    let url: URL;
    try {
      url = new URL(source, "https://origami.invalid");
    } catch {
      blockedResources += 1;
      // Only a provable 1x1 beacon is deleted; a dimension-less content image
      // keeps a placeholder so the layout and the "blocked" affordance stay.
      if (isTrackingPixel(image)) {
        image.remove();
      } else {
        image.removeAttribute("src");
        image.alt ||= "Blocked image";
      }
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;

    const origin = url.origin;
    if (policy.allowRemoteImages || policy.allowedOrigins?.has(origin)) {
      if (!policy.allowRemoteImages) imageSources.add(origin);
      continue;
    }

    blockedResources += 1;
    if (url.hostname) blockedHosts.add(url.hostname);
    blockedOrigins.add(origin);
    if (isTrackingPixel(image)) {
      // An empty broken-image box would paint a white strip.
      image.remove();
      continue;
    }
    image.removeAttribute("src");
    image.alt ||= "Remote image blocked";
    image.classList.add("remote-image-blocked");
  }

  if (!policy.allowRemoteImages) {
    for (const allowedOrigin of policy.allowedOrigins ?? []) {
      try {
        const url = new URL(allowedOrigin);
        if (url.protocol === "http:" || url.protocol === "https:") {
          imageSources.add(url.origin);
        }
      } catch {
        // Ignore malformed persisted allowlist entries.
      }
    }
  }

  // Links leave through the app shell, which only forwards absolute
  // http/https/mailto URLs. A relative or fragment href would resolve against
  // the app's own origin and navigate the webview away from the message.
  for (const anchor of container.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    const href = anchor.getAttribute("href");
    if (href !== null && allowedLinkHref(href) === null) anchor.removeAttribute("href");
  }

  const html = container.innerHTML;
  const blend = !hasAuthoredBackground(container);
  const result: SanitizedMessageHtml = {
    html,
    srcdoc: emailDocument(html, imageSources, safeCanvasColor(policy.canvasColor), blend),
    blockedResources,
    blockedHosts: [...blockedHosts].sort(),
    blockedOrigins: [...blockedOrigins].sort(),
  };
  storeSanitized(cacheKey, policy, raw.length, result);
  return result;
}

function emailDocument(
  html: string,
  imageSources: ReadonlySet<string>,
  canvasColor: string,
  blend: boolean,
): string {
  const contentSecurityPolicy = [
    "default-src 'none'",
    "base-uri 'none'",
    "connect-src 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "font-src data:",
    `img-src ${[...imageSources].join(" ")}`,
    "media-src 'none'",
    "object-src 'none'",
    "script-src 'none'",
    "style-src 'unsafe-inline'",
  ].join("; ");

  // Blending is only safe for mail with no authored page background: a
  // canvas-derived fallback color would otherwise land on the message's own
  // light card. Mail that paints a background keeps the opaque sheet.
  const textColor = blend ? canvasTextColor(canvasColor) : "#141d33";
  const defaults = blend
    ? `color:${textColor} !important}`
    : "color:#141d33 !important;background-color:#ffffff !important}";
  const canvas = blend
    ? `:root{background-color:${canvasColor} !important;color-scheme:light}`
      + ":root body{background-color:transparent !important}"
    : ":root{color-scheme:light}";

  return '<!doctype html><html><head><meta charset="utf-8">'
    + `<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(contentSecurityPolicy)}">`
    + "<style>html,body{margin:0;padding:0}</style>"
    // Email styles are preserved inside the body for compatibility with
    // real-world newsletter markup. Apply the readable fallback after them
    // so a global `body { color: white }` cannot produce white-on-white text.
    + `</head><body>${html}`
    + '<style id="origami-email-defaults">'
    + "html,body{margin:0;padding:0;overflow-x:auto !important;"
    + defaults
    + canvas
    + "</style></body></html>";
}

function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function protectStyleText(value: string): string {
  return value.replace(/<\/style/gi, "<\\/style");
}

const ALLOWED_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/**
 * Normalized external href, or null when the scheme is not system-openable.
 * Rejects javascript:, file:, data:, vbscript:, and custom schemes — including
 * case and ASCII tab/newline obfuscations.
 */
export function allowedLinkHref(href: string): string | null {
  const cleaned = href.trim().replace(/[\t\n\r]/g, "");
  try {
    const url = new URL(cleaned);
    return ALLOWED_LINK_PROTOCOLS.has(url.protocol.toLowerCase()) ? url.href : null;
  } catch {
    return null;
  }
}
