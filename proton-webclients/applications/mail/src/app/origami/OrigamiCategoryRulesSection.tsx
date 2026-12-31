import { useEffect, useState } from 'react';

import { ButtonLike } from '@proton/atoms/Button/ButtonLike';
import DrawerAppHeadline from '@proton/components/components/drawer/views/shared/DrawerAppHeadline';
import DrawerAppSection from '@proton/components/components/drawer/views/shared/DrawerAppSection';

import { origamiInvoke, refreshOrigamiCategoryOverrides } from './adapter';

const CATEGORY_NAMES: Record<string, string> = {
    '24': 'Primary',
    '20': 'Social',
    '21': 'Promotions',
    '25': 'Newsletters',
    '22': 'Updates',
    '26': 'Transactions',
};

interface SubjectRule {
    key: string;
    sender: string;
    subject: string;
    category: string;
}

function parseSubjectRule(row: any): SubjectRule | null {
    if (!Array.isArray(row) || row.length < 3) return null;
    const [scope, key, categoryId] = row.map(String);
    if (scope !== 'subject') return null;
    const colon = key.indexOf(':');
    const pipe = colon >= 0 ? key.indexOf('|', colon + 1) : -1;
    if (colon < 0 || pipe < 0) return null;
    return {
        key,
        sender: key.slice(colon + 1, pipe),
        subject: key.slice(pipe + 1),
        category: CATEGORY_NAMES[categoryId] ?? categoryId,
    };
}

const OrigamiCategoryRulesSection = () => {
    const [rules, setRules] = useState<SubjectRule[]>([]);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');

    const loadRules = async () => {
        try {
            const rows: any[] = (await origamiInvoke('category_overrides')) ?? [];
            if (Array.isArray(rows)) {
                setRules(rows.map(parseSubjectRule).filter((rule): rule is SubjectRule => !!rule));
            } else {
                setRules([]);
            }
            setError('');
        } catch (e: any) {
            setError(String(e?.message ?? e));
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        void loadRules();
    }, []);

    const removeRule = async (rule: SubjectRule) => {
        setBusy(true);
        setError('');
        try {
            await origamiInvoke('delete_category_override', { scope: 'subject', key: rule.key });
            await refreshOrigamiCategoryOverrides();
            await loadRules();
        } catch (e: any) {
            setError(String(e?.message ?? e));
        } finally {
            setBusy(false);
        }
    };

    const clearAll = async () => {
        setBusy(true);
        setError('');
        try {
            await origamiInvoke('clear_category_overrides');
            await refreshOrigamiCategoryOverrides();
            await loadRules();
        } catch (e: any) {
            setError(String(e?.message ?? e));
        } finally {
            setBusy(false);
        }
    };

    return (
        <DrawerAppSection>
            <DrawerAppHeadline>Category rules</DrawerAppHeadline>
            <p className="color-weak text-sm m-0">
                Moving mail into a category learns a sender-and-subject rule so similar mail files there too.
            </p>
            {loading ? (
                <p className="color-weak text-sm m-0">Loading category rules…</p>
            ) : rules.length === 0 ? (
                <p className="color-weak text-sm m-0" data-testid="origami-category-rules-empty">
                    No learned category rules yet.
                </p>
            ) : (
                <div className="flex flex-column gap-2" data-testid="origami-category-rules-list">
                    {rules.map((rule, index) => (
                        <div
                            key={rule.key}
                            className="flex items-center justify-space-between gap-2 p-2 rounded border border-weak"
                        >
                            <div className="min-w-0">
                                <p className="text-bold m-0 text-sm break-word">{rule.subject}</p>
                                <p className="color-weak text-sm m-0 break-word">
                                    From {rule.sender} → {rule.category}
                                </p>
                            </div>
                            <ButtonLike
                                as="button"
                                shape="outline"
                                color="weak"
                                size="small"
                                disabled={busy}
                                data-testid={`origami-category-rule-remove:${index}`}
                                onClick={() => void removeRule(rule)}
                            >
                                Remove
                            </ButtonLike>
                        </div>
                    ))}
                </div>
            )}
            {rules.length > 0 && (
                <div>
                    <ButtonLike
                        as="button"
                        shape="outline"
                        color="danger"
                        fullWidth
                        disabled={busy}
                        data-testid="origami-category-rules-clear"
                        onClick={() => void clearAll()}
                    >
                        Clear all category rules
                    </ButtonLike>
                </div>
            )}
            {error && <p className="color-danger text-sm m-0">{error}</p>}
        </DrawerAppSection>
    );
};

export default OrigamiCategoryRulesSection;
