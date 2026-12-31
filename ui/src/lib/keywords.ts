/** Tags are IMAP keywords and therefore atoms. */
export function normalizeKeyword(raw: string): string {
  return raw.trim().replaceAll(/\s+/g, "-");
}

export function isValidImapKeyword(keyword: string): boolean {
  return keyword.length > 0 && /^[\x21-\x7e]+$/.test(keyword) && !/[(){}%*"\\\]]/.test(keyword);
}
