export interface ParsedRecipient {
  raw: string;
  name: string | null;
  addr: string;
  valid: boolean;
}

export function isValidAddress(address: string): boolean {
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address.trim());
}

function unquoteDisplayName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replaceAll('\\"', '"');
  }
  return trimmed;
}

/** Split a comma-separated recipient list without breaking quoted commas or angle-addresses. */
function splitRecipientSegments(input: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let quoted = false;
  let escaped = false;
  let angle = 0;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quoted && char === "\\") {
      escaped = true;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && char === "<") angle += 1;
    else if (!quoted && char === ">" && angle > 0) angle -= 1;
    else if (!quoted && angle === 0 && char === ",") {
      segments.push(input.slice(start, index));
      start = index + 1;
    }
  }
  segments.push(input.slice(start));
  return segments;
}

function parseRecipientSegment(segment: string): ParsedRecipient[] {
  const trimmed = segment.trim();
  if (!trimmed) return [];
  const angle = trimmed.match(/^(.*?)\s*<([^<>]+)>\s*$/);
  if (angle) {
    const name = unquoteDisplayName(angle[1]) || null;
    const addr = angle[2].trim();
    return [{ raw: trimmed, name, addr, valid: isValidAddress(addr) }];
  }
  if (trimmed.includes("<") || trimmed.includes(">")) {
    return [{ raw: trimmed, name: null, addr: trimmed, valid: false }];
  }
  return trimmed
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => ({
      raw: token,
      name: null,
      addr: token,
      valid: isValidAddress(token),
    }));
}

export function parseRecipientList(value: string): ParsedRecipient[] {
  return splitRecipientSegments(value).flatMap(parseRecipientSegment);
}

export function recipientLabel(recipient: ParsedRecipient): string {
  return recipient.name ?? recipient.addr;
}
