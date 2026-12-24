import { useCallback } from 'react';

import { useGetAddressKeysByUsage } from '@proton/components/hooks/useGetAddressKeysByUsage';
import type { GetMessageKeys } from '@proton/mail-message/store/messages/messagesTypes';
import type { Message } from '@proton/shared/lib/interfaces/mail/Message';

export type UseGetMessageKeys = () => GetMessageKeys;

export const useGetMessageKeys: UseGetMessageKeys = () => {
    const getAddressKeysByUsage = useGetAddressKeysByUsage();

    return useCallback(
        async (message: Pick<Message, 'AddressID'> & Partial<Message>) => {
            // Origami lift: plaintext local messages need no keys; the
            // patched decryptMessage short-circuits before using them.
            // (Address keys are empty in the lift, and resolving them
            // throws "Unexpected number of primary keys".)
            if (
                (message as Message).ParsedHeaders?.['x-origami-plain'] ||
                (typeof message.Body === 'string' && !message.Body.includes('BEGIN PGP MESSAGE'))
            ) {
                return {
                    encryptionKey: undefined,
                    signingKeys: [],
                    decryptionKeys: [],
                    type: 'publicPrivate',
                } as any;
            }

            const { AddressID } = message;
            let encryptionKey;
            let signingKeys;
            let decryptionKeys;
            try {
                ({ encryptionKey, signingKeys, decryptionKeys } = await getAddressKeysByUsage({
                    AddressID,
                    withV6SupportForEncryption: true,
                    // only sign with v4 keys for now, since presence of v6 signatures breaks parsing for some
                    // third-party OpenPGP libs (e.g. RNP), as well as older gopenpgp versions
                    withV6SupportForSigning: false,
                }));
            } catch {
                // Origami lift: addresses have no keys; callers that
                // receive empty keys fall back to plaintext handling.
                return {
                    encryptionKey: undefined,
                    signingKeys: [],
                    decryptionKeys: [],
                    type: 'publicPrivate',
                } as any;
            }

            // verificationKeys are meant to be retrieved through useGetVerificationPreferences
            return {
                encryptionKey,
                signingKeys,
                decryptionKeys,
                type: 'publicPrivate',
            };
        },
        [getAddressKeysByUsage]
    );
};
