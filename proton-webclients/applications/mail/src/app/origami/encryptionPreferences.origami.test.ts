import { RECIPIENT_TYPES } from '@proton/shared/lib/constants';

vi.mock('@proton/account/addressKeys', () => ({
    addressKeysThunk: (args: unknown) => ({ marker: 'addressKeys', args }),
}));
vi.mock('@proton/account/addresses', () => ({
    addressesThunk: () => ({ marker: 'addresses' }),
}));
vi.mock('@proton/account/userKeys', () => ({
    userKeysThunk: () => ({ marker: 'userKeys' }),
}));
vi.mock('@proton/mail/store/mailSettings', () => ({
    mailSettingsThunk: () => ({ marker: 'mailSettings' }),
}));
vi.mock('@proton/account/publicKeys/publicKeysForInbox', () => ({
    getPublicKeysForInboxThunk: () => ({ marker: 'publicKeys' }),
}));
vi.mock('@proton/shared/lib/api/helpers/getPublicKeysVcardHelper', () => ({
    default: vi.fn(async () => ({ pinnedKeys: [], isContact: false })),
}));
vi.mock('@proton/shared/lib/keys/publicKeys', () => ({
    getContactPublicKeyModel: vi.fn(async (args: any) => args),
    getKeyEncryptionCapableStatus: vi.fn(async () => true),
}));
vi.mock('@proton/shared/lib/keys/keyFlags', () => ({
    getKeyHasFlagsToEncrypt: vi.fn(() => true),
}));
vi.mock('@proton/shared/lib/keys/keys', () => ({
    splitKeys: vi.fn(() => ({ publicKeys: [] })),
}));
vi.mock('@proton/shared/lib/keys/getActiveKeys', () => ({
    getActiveAddressKeys: vi.fn(async () => ({ v4: [], v6: [] })),
}));
vi.mock('@proton/shared/lib/keys/getPrimaryKey', () => ({
    getPrimaryActiveAddressKeyForEncryption: vi.fn(() => {
        throw new Error('Unexpected number of primary keys');
    }),
    getPrimaryAddressKeysForSigning: vi.fn(),
}));
vi.mock('@proton/shared/lib/mail/encryptionPreferences', () => ({
    default: vi.fn((publicKeyModel: any, mailSettings: any, selfSend: any) => ({
        publicKeyModel,
        mailSettings,
        selfSend,
    })),
}));

describe('Origami encryption preferences', () => {
    it('falls back to plaintext external preferences for keyless local addresses', async () => {
        const { getEncryptionPreferences } = await import('@proton/mail/store/messages/encryptionPreferences');
        const dispatch = vi.fn(async (action: any) => {
            switch (action?.marker) {
                case 'addresses':
                    return [
                        {
                            ID: 'address-1',
                            Email: 'lodashtea@gmail.com',
                            Receive: 1,
                            Keys: [],
                        },
                    ];
                case 'mailSettings':
                    return {};
                case 'addressKeys':
                    throw new Error('Unexpected number of primary keys');
                default:
                    return null;
            }
        });

        const result: any = await (getEncryptionPreferences as any)(
            { email: 'lodashtea@gmail.com', contactEmailsMap: {} },
            {}
        )(dispatch, () => ({}), { api: {} });

        expect(result.selfSend).toBeUndefined();
        expect(result.publicKeyModel.apiKeysConfig.RecipientType).toBe(RECIPIENT_TYPES.TYPE_EXTERNAL);
        expect(result.publicKeyModel.apiKeysConfig.publicKeys).toEqual([]);
    });

    it('does not hide key errors for own addresses that have keys', async () => {
        const { getEncryptionPreferences } = await import('@proton/mail/store/messages/encryptionPreferences');
        const dispatch = vi.fn(async (action: any) => {
            switch (action?.marker) {
                case 'addresses':
                    return [
                        {
                            ID: 'address-1',
                            Email: 'lodashtea@gmail.com',
                            Receive: 1,
                            Keys: [{ ID: 'key-1' }],
                        },
                    ];
                case 'mailSettings':
                    return {};
                case 'addressKeys':
                    throw new Error('key directory offline');
                default:
                    return null;
            }
        });

        await expect(
            (getEncryptionPreferences as any)(
                { email: 'lodashtea@gmail.com', contactEmailsMap: {} },
                {}
            )(dispatch, () => ({}), { api: {} })
        ).rejects.toThrow('key directory offline');
    });
});
