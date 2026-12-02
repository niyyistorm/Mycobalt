<script lang="ts">
    import { onMount } from "svelte";
    import settings from "$lib/state/settings";
    import { t } from "$lib/i18n/translations";
    import { getDesktopBridge, type DesktopDownloadPrefs } from "$lib/download";

    import { namedSubtitleLanguages } from "$lib/settings/audio-sub-language";
    import { filenameStyleOptions } from "$lib/types/settings";

    import Toggle from "$components/misc/Toggle.svelte";
    import SettingsCategory from "$components/settings/SettingsCategory.svelte";
    import Switcher from "$components/buttons/Switcher.svelte";
    import SettingsButton from "$components/buttons/SettingsButton.svelte";
    import SettingsToggle from "$components/buttons/SettingsToggle.svelte";
    import FilenamePreview from "$components/settings/FilenamePreview.svelte";
    import SettingsDropdown from "$components/settings/SettingsDropdown.svelte";

    import IconFolder from "@tabler/icons-svelte/IconFolder.svelte";
    import IconX from "@tabler/icons-svelte/IconX.svelte";

    const displayLangs = namedSubtitleLanguages($t);

    let desktopBridge = getDesktopBridge();
    let downloadPrefs: DesktopDownloadPrefs | null = null;
    let folderBusy = false;

    onMount(async () => {
        desktopBridge = getDesktopBridge();
        if (desktopBridge?.getDownloadPrefs) {
            try {
                downloadPrefs = await desktopBridge.getDownloadPrefs();
            } catch {}
        }
    });

    const handleChooseFolder = async () => {
        if (!desktopBridge?.pickDefaultDownloadFolder || folderBusy) return;
        folderBusy = true;
        try {
            downloadPrefs = await desktopBridge.pickDefaultDownloadFolder();
        } finally {
            folderBusy = false;
        }
    };

    const handleClearFolder = async () => {
        if (!desktopBridge?.clearDefaultDownloadFolder || folderBusy) return;
        folderBusy = true;
        try {
            downloadPrefs = await desktopBridge.clearDefaultDownloadFolder();
        } finally {
            folderBusy = false;
        }
    };

    const handleToggleAlwaysAsk = async () => {
        if (!desktopBridge?.setAlwaysAskFolder || folderBusy || !downloadPrefs) return;
        folderBusy = true;
        try {
            downloadPrefs = await desktopBridge.setAlwaysAskFolder(!downloadPrefs.alwaysAskFolder);
        } finally {
            folderBusy = false;
        }
    };
</script>

<SettingsCategory sectionId="filename" title={$t("settings.metadata.filename")}>
    <div class="category-inside-group">
        <Switcher big={true}>
            {#each filenameStyleOptions as value}
                <SettingsButton
                    settingContext="save"
                    settingId="filenameStyle"
                    settingValue={value}
                >
                    {$t(`settings.metadata.filename.${value}`)}
                </SettingsButton>
            {/each}
        </Switcher>
        <FilenamePreview />
    </div>
    <div class="subtext">
        {$t("settings.metadata.filename.description")}
    </div>
</SettingsCategory>

<SettingsCategory sectionId="download-folder" title={$t("settings.saving.folder")}>
    {#if desktopBridge?.getDownloadPrefs}
        <div class="folder-card">
            <div class="folder-path-info">
                <div class="folder-label">{$t("settings.saving.folder.current")}</div>
                <div class="folder-path" title={downloadPrefs?.defaultDownloadFolder || ""}>
                    {downloadPrefs?.defaultDownloadFolder || $t("settings.saving.folder.not_set")}
                </div>
            </div>
            <div class="folder-buttons">
                <button
                    class="button elevated folder-action-btn"
                    disabled={folderBusy}
                    on:click={handleChooseFolder}
                >
                    <IconFolder />
                    {$t("settings.saving.folder.choose")}
                </button>
                {#if downloadPrefs?.defaultDownloadFolder}
                    <button
                        class="button elevated folder-action-btn clear-folder-btn"
                        disabled={folderBusy}
                        on:click={handleClearFolder}
                    >
                        <IconX />
                        {$t("settings.saving.folder.clear")}
                    </button>
                {/if}
            </div>
        </div>

        {#if downloadPrefs}
            <div class="toggle-parent" class:disabled={!downloadPrefs.defaultDownloadFolder || folderBusy}>
                <button
                    class="button toggle-container"
                    role="switch"
                    aria-checked={downloadPrefs.alwaysAskFolder}
                    disabled={!downloadPrefs.defaultDownloadFolder || folderBusy}
                    on:click={handleToggleAlwaysAsk}
                >
                    <h4 class="toggle-title">{$t("settings.saving.folder.always_ask.title")}</h4>
                    <Toggle enabled={downloadPrefs.alwaysAskFolder} />
                </button>
                <div class="subtext toggle-description">
                    {$t("settings.saving.folder.always_ask.description")}
                </div>
            </div>
        {/if}
    {:else}
        <div class="subtext">{$t("settings.saving.folder.desktop_only")}</div>
    {/if}
</SettingsCategory>

<SettingsCategory
    sectionId="subtitles"
    title={$t("settings.subtitles")}
>
    <SettingsDropdown
        title={$t("settings.subtitles.title")}
        description={$t("settings.subtitles.description")}
        items={displayLangs}
        settingContext="save"
        settingId="subtitleLang"
        selectedOption={$settings.save.subtitleLang}
        selectedTitle={displayLangs[$settings.save.subtitleLang]}
    />
</SettingsCategory>

<SettingsCategory
    sectionId="metadata"
    title={$t("settings.metadata.file")}
>
    <SettingsToggle
        settingContext="save"
        settingId="disableMetadata"
        title={$t("settings.metadata.disable.title")}
        description={$t("settings.metadata.disable.description")}
    />
</SettingsCategory>

<style>
    .category-inside-group {
        display: flex;
        flex-direction: column;
        gap: 6px;
    }

    .subtext {
        margin-top: -3px;
    }

    .folder-card {
        display: flex;
        flex-direction: row;
        align-items: center;
        justify-content: space-between;
        gap: var(--padding);
        padding: 12px 14px;
        border-radius: var(--border-radius);
        background: var(--button);
        box-shadow: var(--button-box-shadow);
        flex-wrap: wrap;
    }

    .folder-path-info {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
        flex: 1;
    }

    .folder-label {
        font-size: 11.5px;
        font-weight: 600;
        color: var(--gray);
    }

    .folder-path {
        font-size: 13px;
        font-weight: 500;
        color: var(--secondary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .folder-buttons {
        display: flex;
        flex-direction: row;
        gap: 8px;
        flex-shrink: 0;
    }

    .folder-action-btn {
        padding: 7px 11px;
        border-radius: 9px;
        font-size: 12.5px;
        gap: 5px;
    }

    .folder-action-btn :global(svg) {
        width: 15px;
        height: 15px;
    }

    .clear-folder-btn {
        color: var(--medium-red);
    }

    .toggle-parent {
        display: flex;
        flex-direction: column;
        gap: 8px;
        overflow: hidden;
    }

    .toggle-parent.disabled {
        opacity: 0.5;
        pointer-events: none;
    }

    .toggle-container {
        width: 100%;
        display: flex;
        flex-direction: row;
        align-items: center;
        gap: var(--padding);
        justify-content: space-between;
        padding: 12px 14px;
        border-radius: var(--border-radius);
    }

    .toggle-title {
        font-size: 14px;
        font-weight: 500;
        margin: 0;
        text-align: left;
    }

    .toggle-description {
        padding: 0;
    }
</style>
