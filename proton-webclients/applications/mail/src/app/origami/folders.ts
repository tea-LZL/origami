export interface OrigamiFolder {
    id: string;
    accountId: string;
    role?: string;
}

/** Resolve a Proton label/folder bucket to the folder belonging to the same
 *  account as the message being moved. System labels (Trash, Archive, Spam)
 *  contain one folder per account, so taking the first entry crosses accounts. */
export function resolveAccountFolder(
    folders: readonly OrigamiFolder[],
    mailboxByLabelId: ReadonlyMap<string, string[]>,
    labelId: string,
    sourceFolderId: string | undefined
): string | undefined {
    const candidates = mailboxByLabelId.get(labelId) ?? [];
    if (candidates.length === 0) return undefined;
    const accountId = folders.find((folder) => folder.id === sourceFolderId)?.accountId;
    if (!accountId) return candidates.length === 1 ? candidates[0] : undefined;
    return candidates.find((folderId) => folders.find((folder) => folder.id === folderId)?.accountId === accountId);
}
