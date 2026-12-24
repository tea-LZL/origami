// Origami session bypass for the lifted Proton frontend.
//
// Origami owns accounts/sync in Rust; there is no Proton session to
// resume. We log the local authentication store in with a synthetic
// local session and hand bootstrap a fake User built from the first
// Origami account. All subsequent data flows through the fetch
// adapter (adapter.ts), not Proton servers.
import { getFakeUser } from './adapter';

export async function origamiSession(authentication: any, api: any) {
    const user = await getFakeUser();
    const UID = 'origami-local-uid';
    api.UID = UID;
    authentication.login({
        UID,
        keyPassword: '',
        localID: 0,
        persistedSession: { persistent: false, trusted: true },
        clientKey: '',
        offlineKey: '',
    });
    return {
        session: { User: user },
        basename: undefined,
    };
}
