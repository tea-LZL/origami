import type { Envelope } from "./types";

export function threadKey(envelope: Envelope): string {
  if (envelope.threadId) return envelope.threadId;
  const subject = envelope.subject
    .replace(/^\s*((re|fw|fwd)\s*:\s*)+/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase();
  return subject || envelope.messageId || envelope.id;
}

export function threadMembers(envelopes: Envelope[], selected: Envelope | null): Envelope[] {
  if (!selected) return [];
  const key = threadKey(selected);
  return envelopes.filter((envelope) => threadKey(envelope) === key);
}

function sourceKeys(envelope: Envelope): Set<string> {
  return new Set((envelope.sources ?? []).map((source) => `${source.mailboxId}:${source.serverUid}`));
}

function sameLogicalMember(left: Envelope, right: Envelope): boolean {
  if (left.id === right.id) return true;
  const leftSources = sourceKeys(left);
  for (const key of sourceKeys(right)) {
    if (leftSources.has(key)) return true;
  }
  return !!left.messageId && left.messageId === right.messageId;
}

function mergeEnvelopeCopies(existing: Envelope, incoming: Envelope): Envelope {
  const sources = new Map<string, Envelope["sources"][number]>();
  for (const source of [...(existing.sources ?? []), ...(incoming.sources ?? [])]) {
    sources.set(`${source.mailboxId}:${source.serverUid}`, source);
  }
  const allSeen = existing.flags.includes("Seen") && incoming.flags.includes("Seen");
  const flags = Array.from(new Set([
    ...existing.flags.filter((flag) => flag !== "Seen"),
    ...incoming.flags.filter((flag) => flag !== "Seen"),
    ...(allSeen ? ["Seen" as const] : []),
  ]));
  return {
    ...existing,
    // Keep the local row identity but retain every physical copy and merged state.
    flags,
    keywords: Array.from(new Set([...existing.keywords, ...incoming.keywords])).sort(),
    hasAttachment: existing.hasAttachment || incoming.hasAttachment,
    sources: [...sources.values()],
  };
}

/**
 * Merge the loaded-page thread members with cross-folder query results.
 * Loaded entries win on identity collisions; cross-folder rows arrive
 * newest-first and are appended in that order after the locals.
 */
export function mergeThreadMembers(local: Envelope[], cross: Envelope[]): Envelope[] {
  const merged = local.map((envelope) => ({ ...envelope, sources: [...(envelope.sources ?? [])] }));
  for (const incoming of cross) {
    const existing = merged.find((candidate) => sameLogicalMember(candidate, incoming));
    if (existing) {
      const next = mergeEnvelopeCopies(existing, incoming);
      existing.flags = next.flags;
      existing.keywords = next.keywords;
      existing.hasAttachment = next.hasAttachment;
      existing.sources = next.sources;
    } else {
      merged.push(incoming);
    }
  }
  return merged;
}

/**
 * Merge the loaded-page thread members with cross-folder query results.
 * Loaded entries win on id collisions; cross-folder rows arrive newest-first
 * and are appended in that order after the locals.
 */
