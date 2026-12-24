export interface OrigamiAttachmentDto {
    inline?: boolean;
    cid?: string | null;
}

/** Proton's embedded-image pipeline resolves `cid:` references from the
 *  attachment's `Headers`, not from the adapter's flat CID field. */
export function origamiAttachmentHeaders(attachment: OrigamiAttachmentDto): Record<string, string> {
    const headers: Record<string, string> = {};
    if (attachment.cid) {
        headers['content-id'] = String(attachment.cid);
    }
    if (attachment.inline) {
        headers['content-disposition'] = 'inline';
    } else if (attachment.cid) {
        headers['content-disposition'] = 'attachment';
    }
    return headers;
}
