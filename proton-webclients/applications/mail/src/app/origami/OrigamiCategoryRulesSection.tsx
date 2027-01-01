import { useEffect, useState } from 'react';

import { Button } from '@proton/atoms/Button/Button';
import DrawerAppHeadline from '@proton/components/components/drawer/views/shared/DrawerAppHeadline';
import DrawerAppSection from '@proton/components/components/drawer/views/shared/DrawerAppSection';
import SearchInput from '@proton/components/components/input/SearchInput';
import ModalTwo from '@proton/components/components/modalTwo/Modal';
import ModalTwoContent from '@proton/components/components/modalTwo/ModalContent';
import ModalTwoFooter from '@proton/components/components/modalTwo/ModalFooter';
import ModalTwoHeader from '@proton/components/components/modalTwo/ModalHeader';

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
    const [open, setOpen] = useState(false);
    const [search, setSearch] = useState('');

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

    const query = search.trim().toLowerCase();
    const filteredRules = query
        ? rules.filter((rule) =>
              [rule.subject, rule.sender, rule.category].some((value) => value.toLowerCase().includes(query)),
          )
        : rules;

    return (
        <DrawerAppSection>
            <DrawerAppHeadline>Category rules</DrawerAppHeadline>
            <p className="color-weak text-sm m-0">
                Moving mail into a category learns a sender-and-subject rule so similar mail files there too.
            </p>
            <Button
                fullWidth
                shape="outline"
                color="weak"
                data-testid="origami-category-rules-open"
                onClick={() => setOpen(true)}
            >
                Manage category rules
            </Button>

            <ModalTwo open={open} onClose={() => setOpen(false)} size="medium" data-testid="origami-category-rules-modal">
                <ModalTwoHeader
                    title="Category rules"
                    subline="Sender-and-subject rules learned when you move mail into a category."
                />
                <ModalTwoContent>
                    <div className="flex flex-column gap-3">
                        <SearchInput
                            value={search}
                            onChange={setSearch}
                            placeholder="Search category rules"
                            aria-label="Search category rules"
                            data-testid="origami-category-rules-search"
                        />
                        {loading ? (
                            <p className="color-weak text-sm m-0">Loading category rules…</p>
                        ) : rules.length === 0 ? (
                            <p className="color-weak text-sm m-0" data-testid="origami-category-rules-empty">
                                No learned category rules yet.
                            </p>
                        ) : filteredRules.length === 0 ? (
                            <p className="color-weak text-sm m-0" data-testid="origami-category-rules-no-results">
                                No category rules match your search.
                            </p>
                        ) : (
                            <div className="flex flex-column gap-2" data-testid="origami-category-rules-list">
                                {filteredRules.map((rule) => {
                                    const index = rules.indexOf(rule);
                                    return (
                                        <div
                                            key={rule.key}
                                            className="flex items-center justify-space-between flex-nowrap gap-2 p-3 rounded border border-weak"
                                        >
                                            <div className="min-w-0">
                                                <p className="text-semibold m-0 text-sm text-break">{rule.subject}</p>
                                                <p className="color-weak text-sm m-0 text-break">
                                                    From {rule.sender} → {rule.category}
                                                </p>
                                            </div>
                                            <Button
                                                size="small"
                                                shape="outline"
                                                color="weak"
                                                disabled={busy}
                                                data-testid={`origami-category-rule-remove:${index}`}
                                                onClick={() => void removeRule(rule)}
                                            >
                                                Remove
                                            </Button>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                        {error && <p className="color-danger text-sm m-0">{error}</p>}
                    </div>
                </ModalTwoContent>
                <ModalTwoFooter>
                    {rules.length > 0 && (
                        <Button
                            shape="outline"
                            color="danger"
                            disabled={busy}
                            data-testid="origami-category-rules-clear"
                            onClick={() => void clearAll()}
                        >
                            Clear all category rules
                        </Button>
                    )}
                    <Button onClick={() => setOpen(false)}>Close</Button>
                </ModalTwoFooter>
            </ModalTwo>
        </DrawerAppSection>
    );
};

export default OrigamiCategoryRulesSection;
