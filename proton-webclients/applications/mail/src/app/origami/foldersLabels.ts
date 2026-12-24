// Lightweight event bus between the sidebar folder/label gear buttons and
// the full-page Folders and labels settings page (mounted once in PrivateLayout).

export const ORIGAMI_OPEN_FOLDERS_LABELS_EVENT = 'origami:open-folders-labels';

export function openOrigamiFoldersLabels() {
    window.dispatchEvent(new Event(ORIGAMI_OPEN_FOLDERS_LABELS_EVENT));
}
