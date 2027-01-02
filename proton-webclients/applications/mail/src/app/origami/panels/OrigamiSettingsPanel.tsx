import { useEffect, useState } from 'react';

import { userActions } from '@proton/account/user';
import { useUser } from '@proton/account/user/hooks';
import { userSettingsActions } from '@proton/account/userSettings';
import { useUserSettings } from '@proton/account/userSettings/hooks';
import { useApi } from '@proton/app-context/useApi';
import { Toggle } from '@proton/atoms/Toggle/Toggle';
import { ButtonLike } from '@proton/atoms/Button/ButtonLike';
import DrawerAppHeadline from '@proton/components/components/drawer/views/shared/DrawerAppHeadline';
import DrawerAppSection from '@proton/components/components/drawer/views/shared/DrawerAppSection';
import QuickSettingsSectionRow from '@proton/components/components/drawer/views/quickSettings/QuickSettingsSectionRow';
import useDrawer from '@proton/components/hooks/drawer/useDrawer';
import DropdownMenu from '@proton/components/components/dropdown/DropdownMenu';
import DropdownMenuButton from '@proton/components/components/dropdown/DropdownMenuButton';
import SimpleDropdown from '@proton/components/components/dropdown/SimpleDropdown';
import { DropdownSizeUnit } from '@proton/components/components/dropdown/utils';
import Info from '@proton/components/components/link/Info';
import Option from '@proton/components/components/option/Option';
import SelectTwo from '@proton/components/components/selectTwo/SelectTwo';
import ThemeCard from '@proton/components/containers/themes/ThemeCard';
import { IcColumnOne } from '@proton/icons/icons/IcColumnOne';
import { IcColumnTwo } from '@proton/icons/icons/IcColumnTwo';
import { IcDensityHigh } from '@proton/icons/icons/IcDensityHigh';
import { IcDensityLow } from '@proton/icons/icons/IcDensityLow';
import { IcMoon } from '@proton/icons/icons/IcMoon';
import { IcSun } from '@proton/icons/icons/IcSun';
import { IcWindowMaximised } from '@proton/icons/icons/IcWindowMaximised';
import { IcWindowSmall } from '@proton/icons/icons/IcWindowSmall';
import { useUpdateMailSetting } from '@proton/mail/hooks/useUpdateMailSetting';
import { useMailSettings } from '@proton/mail/store/mailSettings/hooks';
import { useDispatch } from '@proton/redux-shared-store/sharedProvider';
import { updateDensity, updateTheme } from '@proton/shared/lib/api/settings';
import { DRAWER_NATIVE_APPS } from '@proton/shared/lib/drawer/interfaces';
import type { DENSITY } from '@proton/shared/lib/constants';
import type { UserSettings } from '@proton/shared/lib/interfaces/UserSettings';
import { useIsNgc } from '@proton/theme/NgcThemeProvider';

import {
    applyOrigamiTheme,
    getOrigamiTheme,
    getOrigamiThemeSlots,
    getStorageLimitBytes,
    getStorageLimitGb,
    isDarkThemeName,
    nativeThemeSettingPayload,
    ORIGAMI_THEMES,
    ORIGAMI_THEME_LABELS,
    origamiInvoke,
    PROTON_THEMES,
    resolveOrigamiTheme,
    retryOrigamiDownload,
    setOrigamiThemeSlot,
    setOrigamiThemeSync,
    setStorageLimitGb,
} from '../adapter';
import { openOrigamiAccountsManager } from '../accountsManager';
import OrigamiCategoryRulesSection from '../OrigamiCategoryRulesSection';
import OrigamiUpdateSettings from '../OrigamiUpdateSettings';
import desktopIconDark from '../desktop-icon-dark.png';
import desktopIconLight from '../desktop-icon-light.png';
import { openOrigamiFoldersLabels } from '../foldersLabels';

interface NotificationSettings {
    preview: string;
    folderScope: string;
    groupedPerAccount: boolean;
    quietHours?: { start: string; end: string } | null;
}

const fieldStyle: React.CSSProperties = {
    background: 'var(--background-norm)',
    border: '1px solid var(--border-norm)',
    color: 'var(--text-norm)',
    borderRadius: 6,
    padding: '6px 8px',
    width: '100%',
};

const StorageSettingsSection = () => {
    const [limitText, setLimitText] = useState(String(getStorageLimitGb()));
    const [user] = useUser();
    const dispatch = useDispatch();
    const isNgc = useIsNgc();

    const applyLimit = (raw: string) => {
        const value = Number(raw);
        if (!Number.isFinite(value) || value <= 0) {
            return;
        }
        setStorageLimitGb(value);
        const bytes = getStorageLimitBytes();
        if (user) {
            dispatch(
                userActions.fulfilled({
                    ...user,
                    MaxSpace: bytes,
                    MaxBaseSpace: bytes,
                    MaxDriveSpace: bytes,
                } as any),
            );
        }
    };

    const commit = (raw: string) => {
        applyLimit(raw);
        setLimitText(String(getStorageLimitGb()));
    };

    return (
        <DrawerAppSection>
            <DrawerAppHeadline>Storage</DrawerAppHeadline>
            <QuickSettingsSectionRow
                label="Local storage limit"
                isNgc={isNgc}
                action={
                    <span className="flex items-center gap-2" style={{ color: 'var(--text-norm)' }}>
                        <input
                            type="number"
                            min={1}
                            step={1}
                            aria-label="Local storage limit (GB)"
                            data-testid="origami-storage-limit"
                            style={{ ...fieldStyle, width: 76, padding: '4px 6px' }}
                            value={limitText}
                            onChange={(e) => {
                                setLimitText(e.target.value);
                                applyLimit(e.target.value);
                            }}
                            onBlur={(e) => commit(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                            }}
                        />
                        <span className="text-sm">GB</span>
                    </span>
                }
            />
            <p className="color-weak text-sm m-0">Used for the sidebar storage meter. Default 10 GB.</p>
            <QuickSettingsSectionRow
                label="Offline mail"
                isNgc={isNgc}
                action={
                    <ButtonLike
                        as="button"
                        shape="outline"
                        color="weak"
                        onClick={() => retryOrigamiDownload()}
                    >
                        Download for offline use
                    </ButtonLike>
                }
            />
            <p className="color-weak text-sm m-0">
                Caches Inbox, Sent, and Drafts message bodies for offline reading and search.
                Spam, Trash, Archive, and custom folders stay on-demand.
            </p>
        </DrawerAppSection>
    );
};

const AccountsSettingsSection = () => {
    const [count, setCount] = useState<number | null>(null);
    useEffect(() => {
        let alive = true;
        origamiInvoke('list_accounts')
            .then((rows: any) => {
                if (alive && Array.isArray(rows)) setCount(rows.length);
            })
            .catch(() => {});
        return () => {
            alive = false;
        };
    }, []);
    return (
        <DrawerAppSection>
            <DrawerAppHeadline>Accounts</DrawerAppHeadline>
            <p className="color-weak text-sm m-0">
                {count === null ? 'Loading accounts…' : `${count} account${count === 1 ? '' : 's'} configured`}
            </p>
            <div className="flex flex-column gap-2">
                <ButtonLike
                    as="button"
                    shape="outline"
                    color="weak"
                    fullWidth
                    onClick={() => openOrigamiAccountsManager()}
                >
                    Manage accounts
                </ButtonLike>
                <ButtonLike
                    as="button"
                    shape="outline"
                    color="weak"
                    fullWidth
                    onClick={() => openOrigamiAccountsManager({ add: true })}
                >
                    Add another account
                </ButtonLike>
            </div>
        </DrawerAppSection>
    );
};

/** Link out to the full-page Folders and labels settings. */
const FoldersLabelsSettingsSection = () => {
    const { appInView, toggleDrawerApp } = useDrawer();
    const open = () => {
        openOrigamiFoldersLabels();
        if (appInView === DRAWER_NATIVE_APPS.QUICK_SETTINGS) {
            toggleDrawerApp({ app: DRAWER_NATIVE_APPS.QUICK_SETTINGS })();
        }
    };
    return (
        <DrawerAppSection>
            <DrawerAppHeadline>Folders and labels</DrawerAppHeadline>
            <ButtonLike
                as="button"
                shape="outline"
                color="weak"
                fullWidth
                onClick={open}
                data-testid="origami-open-folders-labels"
            >
                Manage folders and labels
            </ButtonLike>
        </DrawerAppSection>
    );
};

interface RuleRow {
    id: string;
    name: string;
    enabled?: boolean;
    matchQuery?: string;
}

/** Filters (core rules): read-only list + Run now. The full rule
 *  builder is deferred (see plan Task 11). */
const FiltersSection = () => {
    const [rules, setRules] = useState<RuleRow[]>([]);
    const [result, setResult] = useState('');
    useEffect(() => {
        origamiInvoke('list_rules')
            .then((r: any) => {
                if (Array.isArray(r)) setRules(r);
            })
            .catch(() => {});
    }, []);
    const runNow = async () => {
        setResult('');
        try {
            const n = await origamiInvoke('run_rules_now', { accountId: null });
            setResult(`Applied to ${n} messages`);
        } catch (e: any) {
            setResult(String(e?.message ?? e));
        }
    };
    return (
        <DrawerAppSection>
            <DrawerAppHeadline>Filters</DrawerAppHeadline>
            {rules.length === 0 ? (
                <p className="color-weak text-sm m-0">No filters yet.</p>
            ) : (
                rules.map((r) => (
                    <div key={r.id} className="p-2 rounded border border-weak">
                        <p className="text-bold m-0">{r.name}</p>
                        <p className="color-weak text-sm m-0">{r.enabled === false ? 'Disabled' : 'Enabled'}</p>
                    </div>
                ))
            )}
            <div>
                <button
                    type="button"
                    className="button button-norm"
                    style={{ padding: '8px 18px' }}
                    onClick={() => void runNow()}
                >
                    Run now
                </button>
                {result && <span className="ml-2 text-sm">{result}</span>}
            </div>
        </DrawerAppSection>
    );
};

interface ThemeOption {
    value: string;
    label: string;
}

const themeThumbColors = (value: string) => {
    const o = ORIGAMI_THEMES[value];
    if (o) {
        return { prominent: o.sunken, standard: o.raised, primary: o.accent, weak: o.muted };
    }
    const vars = PROTON_THEMES[value]?.vars ?? {};
    return {
        prominent: vars['--background-weak'] ?? vars['--background-norm'] ?? '#888888',
        standard: vars['--background-norm'] ?? '#ffffff',
        primary: vars['--primary'] ?? '#6d4aff',
        weak: vars['--text-weak'] ?? vars['--text-norm'] ?? '#888888',
    };
};

/** Day/Night theme picker modeled on Proton's ThemeSyncModeDropdown:
 *  labeled row with sun/moon icon + outline dropdown with thumbnails. */
const ThemeSlotDropdown = ({
    mode,
    value,
    options,
    onChange,
    testId,
}: {
    mode: 'light' | 'dark';
    value: string;
    options: ThemeOption[];
    onChange: (value: string) => void;
    testId: string;
}) => {
    const selected = options.find((o) => o.value === value);
    const label = selected?.label ?? value;
    return (
        <div>
            <div className="flex justify-space-between flex-nowrap gap-2 mb-2">
                <div className="flex items-center flex-nowrap gap-2 text-sm">
                    {mode === 'light' ? (
                        <IcSun className="color-weak shrink-0" />
                    ) : (
                        <IcMoon className="color-weak shrink-0" />
                    )}
                    <span className="color-weak">{mode === 'light' ? 'Day theme' : 'Night theme'}</span>
                </div>
            </div>
            <div data-testid={testId}>
                <SimpleDropdown
                    as={ButtonLike}
                    shape="outline"
                    color="weak"
                    type="button"
                    originalPlacement="bottom"
                    dropdownClassName="quickSettingsThemeDropdown"
                    content={
                        <>
                            <span className="w-custom" style={{ '--w-custom': '2.75rem' } as React.CSSProperties}>
                                <ThemeCard
                                    label={label}
                                    id={`id_${value}`}
                                    size="small"
                                    colors={themeThumbColors(value)}
                                    as="div"
                                    className="rounded-sm"
                                />
                            </span>
                            <span className="flex-1">{label}</span>
                        </>
                    }
                    contentProps={{
                        size: { width: DropdownSizeUnit.Anchor, height: DropdownSizeUnit.Dynamic, maxHeight: '10rem' },
                    }}
                    className="w-full flex flex-nowrap justify-space-between p-2 gap-3 text-left"
                >
                    <DropdownMenu>
                        {options.map((option) => (
                            <DropdownMenuButton
                                key={option.value}
                                isSelected={value === option.value}
                                className="flex flex-nowrap items-center gap-3"
                                data-testid={`origami-theme-option-${option.value}`}
                                onClick={() => onChange(option.value)}
                            >
                                <span
                                    className="w-custom"
                                    style={{ '--w-custom': '2.75rem' } as React.CSSProperties}
                                >
                                    <ThemeCard
                                        label={option.label}
                                        id={`id_${option.value}`}
                                        size="small"
                                        colors={themeThumbColors(option.value)}
                                        selected={value === option.value}
                                        onChange={() => {}}
                                        as="div"
                                        className={
                                            'rounded-sm border ' +
                                            (value === option.value ? 'border-primary' : 'border-weak')
                                        }
                                    />
                                </span>
                                <span className="">{option.label}</span>
                            </DropdownMenuButton>
                        ))}
                    </DropdownMenu>
                </SimpleDropdown>
            </div>
        </div>
    );
};

/** Lift replacement for Proton quick settings: Proton's own drawer
 *  components (section cards, rows, SelectTwo/Toggle, theme dropdowns)
 *  wired to the adapter prefs store + Origami core notification and
 *  account commands. Deliberately no "All settings" / "Get the Proton
 *  Mail apps" buttons: this drawer is the settings surface. */
const OrigamiSettingsPanel = () => {
    const [settings, setSettings] = useState<NotificationSettings | null>(null);
    const [info, setInfo] = useState<{ name?: string; coreVersion?: string; shellVersion?: string }>({});
    const [slots, setSlots] = useState(() => getOrigamiThemeSlots());
    const [desktopIcon, setDesktopIcon] = useState<'light' | 'dark'>(() =>
        localStorage.getItem('origami-desktop-icon') === 'dark' ? 'dark' : 'light',
    );
    const [saved, setSaved] = useState(false);
    const [error, setError] = useState('');

    const [mailSettings] = useMailSettings();
    const [userSettings] = useUserSettings();
    const { update, isLoading } = useUpdateMailSetting();
    const api = useApi();
    const dispatch = useDispatch();
    const isNgc = useIsNgc();

    useEffect(() => {
        let alive = true;
        Promise.all([
            origamiInvoke('get_notification_settings').catch(() => null),
            origamiInvoke('app_info').catch(() => ({})),
        ]).then(([notif, appInfo]) => {
            if (!alive) return;
            if (notif) setSettings(notif);
            if (appInfo && typeof appInfo === 'object') setInfo(appInfo);
        });
        const shellBridge = (window as any).__ORIGAMI_SHELL__;
        if (shellBridge?.getDesktopIcon) {
            Promise.resolve(shellBridge.getDesktopIcon())
                .then((mode: unknown) => {
                    if (!alive) return;
                    if (mode === 'light' || mode === 'dark') {
                        setDesktopIcon(mode);
                        localStorage.setItem('origami-desktop-icon', mode);
                    }
                })
                .catch(() => {});
        }
        return () => {
            alive = false;
        };
    }, []);

    const chooseDesktopIcon = async (mode: 'light' | 'dark') => {
        setDesktopIcon(mode);
        localStorage.setItem('origami-desktop-icon', mode);
        const shellBridge = (window as any).__ORIGAMI_SHELL__;
        try {
            await shellBridge?.setDesktopIcon?.(mode);
        } catch {
            // native shell unavailable (browser harness); preference still persists
        }
    };

    const save = async () => {
        if (!settings) return;
        setError('');
        setSaved(false);
        try {
            await origamiInvoke('update_notification_settings', { settings });
            setSaved(true);
        } catch (e: any) {
            setError(String(e?.message ?? e));
        }
    };

    const handleChangeDensity = async (density: number) => {
        try {
            const { UserSettings } = await api<{ UserSettings: UserSettings }>(
                updateDensity(density as DENSITY),
            );
            dispatch(userSettingsActions.set({ UserSettings }));
        } catch {
            // api layer surfaces the error; density stays unchanged
        }
    };

    // Drive Proton's native ThemeProvider (exact theme stylesheet) from
    // the slots; our var sheet (also applied for immediacy) clears
    // itself for Proton themes inside applyOrigamiTheme.
    const syncNativeTheme = async (nextSlots: typeof slots, applied: string) => {
        try {
            const payload = nativeThemeSettingPayload(nextSlots, applied);
            const { UserSettings } = await api<{ UserSettings: UserSettings }>(updateTheme(payload));
            dispatch(userSettingsActions.set({ UserSettings }));
        } catch {
            // api layer surfaces the error; sheet path already applied
        }
    };

    const applySlot = (slot: 'day' | 'night', value: string) => {
        setOrigamiThemeSlot(slot, value);
        const next = { ...slots, [slot]: value };
        setSlots(next);
        if (slots.sync) {
            const applied = resolveOrigamiTheme();
            applyOrigamiTheme(applied);
            void syncNativeTheme(next, applied);
        } else {
            applyOrigamiTheme(value);
            void syncNativeTheme(next, value);
        }
    };

    const pickManual = (value: string) => {
        const slot = isDarkThemeName(value) ? 'night' : 'day';
        setOrigamiThemeSlot(slot, value);
        const next = { ...slots, [slot]: value, sync: false };
        setSlots(next);
        applyOrigamiTheme(value);
        void syncNativeTheme(next, value);
    };

    const toggleSync = (on: boolean) => {
        setOrigamiThemeSync(on);
        const next = { ...slots, sync: on };
        setSlots(next);
        if (on) {
            const applied = resolveOrigamiTheme();
            applyOrigamiTheme(applied);
            void syncNativeTheme(next, applied);
        } else {
            const applied = getOrigamiTheme();
            void syncNativeTheme(next, applied);
            if (!isDarkThemeName(applied) && next.day) {
                // manual mode keeps the last applied theme; nothing to do
            }
        }
    };

    const fieldRow = (label: string, control: React.ReactNode) => (
        <label className="flex flex-column gap-1">
            <span className="text-sm color-weak">{label}</span>
            {control}
        </label>
    );

    const dayThemes: ThemeOption[] = [
        ...Object.entries(ORIGAMI_THEME_LABELS)
            .filter(([value]) => !ORIGAMI_THEMES[value]?.dark)
            .map(([value, label]) => ({ value, label })),
        ...Object.entries(PROTON_THEMES)
            .filter(([, t]) => !t.dark)
            .map(([value, t]) => ({ value, label: t.label })),
    ];
    const nightThemes: ThemeOption[] = [
        ...Object.entries(ORIGAMI_THEME_LABELS)
            .filter(([value]) => ORIGAMI_THEMES[value]?.dark)
            .map(([value, label]) => ({ value, label })),
        ...Object.entries(PROTON_THEMES)
            .filter(([, t]) => t.dark)
            .map(([value, t]) => ({ value, label: t.label })),
    ];

    const viewLayout = mailSettings?.ViewLayout ?? 0;
    const composerMode = mailSettings?.ComposerMode ?? 0;
    const shortcuts = mailSettings?.Shortcuts ?? 1;
    const density = userSettings?.Density ?? 1;
    const currentThemeName = getOrigamiTheme();
    const currentThemeLabel =
        ORIGAMI_THEME_LABELS[currentThemeName] ?? PROTON_THEMES[currentThemeName]?.label ?? currentThemeName;

    const viewLayoutOptions = [
        { icon: IcColumnTwo, value: 0, text: 'Column' },
        { icon: IcColumnOne, value: 1, text: 'Row' },
    ];
    const densityOptions = [
        { icon: IcDensityLow, value: 0, text: 'Comfortable' },
        { icon: IcDensityHigh, value: 1, text: 'Compact' },
    ];
    const composerSizeOptions = [
        { icon: IcWindowSmall, value: 0, text: 'Normal' },
        { icon: IcWindowMaximised, value: 1, text: 'Maximized' },
    ];

    const selectRow = (
        label: string,
        value: number,
        options: { icon: any; value: number; text: string }[],
        onValue: (v: number) => void,
        testId: string,
        loading: boolean,
    ) => (
        <QuickSettingsSectionRow
            label={label}
            isNgc={isNgc}
            action={
                <SelectTwo
                    unstyled={!isNgc}
                    originalPlacement="bottom-end"
                    value={value}
                    onValue={onValue}
                    renderSelected={(selected) => {
                        const found = options.find((o) => o.value === selected);
                        return <>{found?.text}</>;
                    }}
                    disabled={loading}
                    loading={loading}
                    data-testid={testId}
                >
                    {options.map((option) => (
                        <Option
                            key={option.value}
                            value={option.value}
                            title={option.text}
                            className="flex items-center flex-nowrap gap-2 shrink-0"
                        >
                            <>
                                <option.icon className="shrink-0" />
                                <span className="text-nowrap shrink-0">{option.text}</span>
                            </>
                        </Option>
                    ))}
                </SelectTwo>
            }
        />
    );

    return (
        <div
            className="flex flex-column flex-nowrap gap-2 p-2 h-full"
            data-testid="origami-settings-panel"
            style={{ overflowY: 'auto', overflowX: 'hidden', minWidth: 0 }}
        >
            <DrawerAppSection>
                {selectRow(
                    'Layout',
                    viewLayout,
                    viewLayoutOptions,
                    (v) => update('ViewLayout', v),
                    'mail-quick-settings:mailbox-layout-select',
                    isLoading('ViewLayout'),
                )}
                {selectRow(
                    'Density',
                    density,
                    densityOptions,
                    (v) => void handleChangeDensity(v),
                    'mail-quick-settings:mailbox-density-select',
                    false,
                )}
                {selectRow(
                    'Composer',
                    composerMode,
                    composerSizeOptions,
                    (v) => update('ComposerMode', v),
                    'mail-quick-settings:composer-size-select',
                    isLoading('ComposerMode'),
                )}
            </DrawerAppSection>

            <DrawerAppSection className="pb-4">
                <DrawerAppHeadline>
                    {slots.sync ? (
                        'Theme'
                    ) : (
                        <>
                            Theme:
                            <span className="color-weak ml-1 text-no-bold" data-testid="origami-settings:current-theme">
                                {currentThemeLabel}
                            </span>
                        </>
                    )}
                </DrawerAppHeadline>
                <QuickSettingsSectionRow
                    isNgc={isNgc}
                    hasBottomBorder={false}
                    label="Sync with system"
                    labelInfo={
                        <Info title="Automatically switch between your preferred themes for day and night in sync with your system’s day and night modes" />
                    }
                    labelProps={{ htmlFor: 'origami-theme-sync-toggle' }}
                    action={
                        <Toggle
                            id="origami-theme-sync-toggle"
                            className="ml-6"
                            checked={slots.sync}
                            onChange={(e) => toggleSync(e.target.checked)}
                            data-testid="origami-theme-sync-toggle"
                        />
                    }
                    ellipsisOnText={false}
                />
                {slots.sync ? (
                    <div className="flex *:min-size-auto flex-column gap-4 mt-1">
                        <ThemeSlotDropdown
                            mode="light"
                            value={slots.day}
                            options={dayThemes}
                            onChange={(v) => applySlot('day', v)}
                            testId="origami-theme-day-select"
                        />
                        <ThemeSlotDropdown
                            mode="dark"
                            value={slots.night}
                            options={nightThemes}
                            onChange={(v) => applySlot('night', v)}
                            testId="origami-theme-night-select"
                        />
                    </div>
                ) : (
                    <ul
                        className="unstyled m-0 grid-auto-fill gap-4 mt-1"
                        style={{ '--min-grid-template-column-size': '4rem' } as React.CSSProperties}
                    >
                        {[...dayThemes, ...nightThemes].map((t) => (
                            <li key={t.value}>
                                <ThemeCard
                                    label={t.label}
                                    id={`id_${t.value}`}
                                    size="medium"
                                    colors={themeThumbColors(t.value)}
                                    selected={currentThemeName === t.value}
                                    onChange={() => pickManual(t.value)}
                                    data-testid={`origami-theme-card-${t.value}`}
                                />
                            </li>
                        ))}
                    </ul>
                )}
            </DrawerAppSection>

            <DrawerAppSection className="pb-4">
                <DrawerAppHeadline>Desktop icon</DrawerAppHeadline>
                <p className="color-weak text-sm m-0 mb-2">
                    Pick the Origami icon that stays visible on your light or dark desktop background.
                </p>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                    {(
                        [
                            {
                                mode: 'light' as const,
                                label: 'Light desktop',
                                background: '#f4f5f8',
                                border: '#d5d8df',
                                text: '#242830',
                                icon: desktopIconLight,
                            },
                            {
                                mode: 'dark' as const,
                                label: 'Dark desktop',
                                background: '#1b1d22',
                                border: '#3b404b',
                                text: '#f1f3f7',
                                icon: desktopIconDark,
                            },
                        ] as const
                    ).map((option) => {
                        const selected = desktopIcon === option.mode;
                        return (
                            <button
                                key={option.mode}
                                type="button"
                                aria-pressed={selected}
                                data-testid={`origami-settings:desktop-icon-${option.mode}`}
                                onClick={() => void chooseDesktopIcon(option.mode)}
                                style={{
                                    display: 'flex',
                                    flexDirection: 'column',
                                    alignItems: 'center',
                                    gap: 6,
                                    padding: 10,
                                    borderRadius: 10,
                                    border: `2px solid ${
                                        selected ? 'var(--primary)' : option.border
                                    }`,
                                    background: option.background,
                                    color: option.text,
                                    cursor: 'pointer',
                                    minWidth: 0,
                                }}
                            >
                                <img
                                    src={option.icon}
                                    alt=""
                                    width={48}
                                    height={48}
                                    style={{ display: 'block', width: 48, height: 48 }}
                                />
                                <span style={{ fontSize: 12, fontWeight: selected ? 600 : 400 }}>
                                    {option.label}
                                </span>
                                <span
                                    className="text-xs"
                                    style={{
                                        color: selected ? 'var(--primary)' : 'inherit',
                                        opacity: selected ? 1 : 0.7,
                                    }}
                                >
                                    {selected ? 'Selected' : 'Use this icon'}
                                </span>
                            </button>
                        );
                    })}
                </div>
            </DrawerAppSection>

            <DrawerAppSection>
                <QuickSettingsSectionRow
                    label="Keyboard shortcuts"
                    isNgc={isNgc}
                    labelInfo={<Info title="Open shortcut cheat sheet" />}
                    labelProps={{ htmlFor: 'toggle-shortcuts' }}
                    action={
                        <Toggle
                            id="toggle-shortcuts"
                            checked={shortcuts === 1}
                            onChange={(e) => update('Shortcuts', e.target.checked ? 1 : 0)}
                            data-testid="origami-shortcuts-toggle"
                        />
                    }
                />
            </DrawerAppSection>

            <DrawerAppSection className="pb-4">
                <DrawerAppHeadline>Notifications</DrawerAppHeadline>
                {settings ? (
                    <>
                        <QuickSettingsSectionRow
                            label="Preview"
                            isNgc={isNgc}
                            action={
                                <SelectTwo
                                    unstyled={!isNgc}
                                    originalPlacement="bottom-end"
                                    value={settings.preview}
                                    onValue={(v: string) => setSettings({ ...settings, preview: v })}
                                    renderSelected={(selected) => {
                                        const labels: Record<string, string> = {
                                            full: 'Full message',
                                            sender_only: 'Sender only',
                                            hidden: 'Hidden',
                                        };
                                        return <>{labels[selected as string] ?? selected}</>;
                                    }}
                                >
                                    <Option value="full" title="Full message">
                                        Full message
                                    </Option>
                                    <Option value="sender_only" title="Sender only">
                                        Sender only
                                    </Option>
                                    <Option value="hidden" title="Hidden">
                                        Hidden
                                    </Option>
                                </SelectTwo>
                            }
                        />
                        <QuickSettingsSectionRow
                            label="Folder scope"
                            isNgc={isNgc}
                            action={
                                <SelectTwo
                                    unstyled={!isNgc}
                                    originalPlacement="bottom-end"
                                    value={settings.folderScope}
                                    onValue={(v: string) => setSettings({ ...settings, folderScope: v })}
                                    renderSelected={(selected) => {
                                        const labels: Record<string, string> = {
                                            all: 'All folders',
                                            inbox: 'Inbox only',
                                        };
                                        return <>{labels[selected as string] ?? selected}</>;
                                    }}
                                >
                                    <Option value="all" title="All folders">
                                        All folders
                                    </Option>
                                    <Option value="inbox" title="Inbox only">
                                        Inbox only
                                    </Option>
                                </SelectTwo>
                            }
                        />
                        <QuickSettingsSectionRow
                            label="Group notifications per account"
                            isNgc={isNgc}
                            labelProps={{ htmlFor: 'origami-notif-grouped-toggle' }}
                            action={
                                <Toggle
                                    id="origami-notif-grouped-toggle"
                                    checked={settings.groupedPerAccount}
                                    onChange={(e) =>
                                        setSettings({ ...settings, groupedPerAccount: e.target.checked })
                                    }
                                />
                            }
                        />
                        <div>
                            <button
                                type="button"
                                className="button button-solid-norm"
                                style={{ padding: '8px 18px', marginTop: 4 }}
                                onClick={save}
                            >
                                Save notifications
                            </button>
                            {saved && <span className="color-success ml-2">Saved</span>}
                            {error && <span className="color-danger ml-2">{error}</span>}
                        </div>
                    </>
                ) : (
                    <p className="color-weak text-sm m-0">Loading notification settings…</p>
                )}
            </DrawerAppSection>

            <StorageSettingsSection />

            <AccountsSettingsSection />

            <FoldersLabelsSettingsSection />

            <OrigamiCategoryRulesSection />

            <FiltersSection />

            <DrawerAppSection>
                <DrawerAppHeadline>About</DrawerAppHeadline>
                <p className="color-weak text-sm m-0">
                    {info.name ?? 'Origami'} {info.coreVersion ? `· core ${info.coreVersion}` : ''}
                    {info.shellVersion ? ` · shell ${info.shellVersion}` : ''}
                </p>
                <OrigamiUpdateSettings />
            </DrawerAppSection>
        </div>
    );
};

export default OrigamiSettingsPanel;
