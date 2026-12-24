import { c } from 'ttag';

import Info from '@proton/components/components/link/Info';
import type { ESIndexingState } from '@proton/encrypted-search/models/interfaces';

interface Props {
    esIndexingProgressState: ESIndexingState;
}

/** Origami lift: content search is backed by the local Rust FTS index, so
 *  Proton's browser-download/encrypted-search onboarding is not needed. */
const EncryptedSearchField = (_props: Props) => {
    const esTitle = <span className="mr-2">{c('Action').t`Search message content`}</span>;
    const info = (
        <Info
            questionMark
            title={c('Info')
                .t`Keywords are matched locally against indexed message subjects, senders, and downloaded message bodies.`}
        />
    );

    return (
        <div className="pt-0">
            <div className="flex flex-nowrap items-center mb-4">
                <div className="text-bold p-0 pr-4 flex flex-1 items-center">
                    {esTitle}
                    {info}
                </div>
                <span className="color-weak text-sm" data-testid="origami-content-search:enabled">
                    {c('Info').t`Enabled`}
                </span>
            </div>
        </div>
    );
};

export default EncryptedSearchField;
