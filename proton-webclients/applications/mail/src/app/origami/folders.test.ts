import { resolveAccountFolder } from './folders';

const folders = [
    { id: 'a-drafts', accountId: 'account-a', role: 'Drafts' },
    { id: 'a-trash', accountId: 'account-a', role: 'Trash' },
    { id: 'b-drafts', accountId: 'account-b', role: 'Drafts' },
    { id: 'b-trash', accountId: 'account-b', role: 'Trash' },
];
const labels = new Map<string, string[]>([
    ['3', ['a-trash', 'b-trash']],
    ['8', ['a-drafts', 'b-drafts']],
]);

describe('resolveAccountFolder', () => {
    it('routes a draft delete to the trash folder for the draft account', () => {
        expect(resolveAccountFolder(folders, labels, '3', 'b-drafts')).toBe('b-trash');
    });

    it('keeps the first matching folder within the same account', () => {
        expect(resolveAccountFolder(folders, labels, '3', 'a-drafts')).toBe('a-trash');
    });

    it('does not cross accounts when the source folder is unknown', () => {
        expect(resolveAccountFolder(folders, labels, '3', 'missing')).toBeUndefined();
    });
});
