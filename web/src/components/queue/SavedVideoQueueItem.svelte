<script lang="ts">
    import { get } from "svelte/store";
    import { t } from "$lib/i18n/translations";
    import { formatFileSize } from "$lib/util";
    import { getDesktopBridge } from "$lib/download";
    import { createDialog } from "$lib/state/dialogs";
    import { queueVisible } from "$lib/state/queue-visibility";
    import { downloadSavedQuality } from "$lib/api/saving-handler";
    import {
        pruneVideoDownloadPaths,
        reconcileSavedDownloads,
        removeSavedVideo,
        savedVideoRuntime,
        savedVideos,
        type SavedVideoItem,
    } from "$lib/state/saved-videos";

    import IconX from "@tabler/icons-svelte/IconX.svelte";
    import IconCheck from "@tabler/icons-svelte/IconCheck.svelte";
    import IconMovie from "@tabler/icons-svelte/IconMovie.svelte";
    import IconMusic from "@tabler/icons-svelte/IconMusic.svelte";
    import IconFolder from "@tabler/icons-svelte/IconFolder.svelte";
    import IconFolderOpen from "@tabler/icons-svelte/IconFolderOpen.svelte";
    import IconExternalLink from "@tabler/icons-svelte/IconExternalLink.svelte";
    import IconLoader2 from "@tabler/icons-svelte/IconLoader2.svelte";
    import IconExclamationCircle from "@tabler/icons-svelte/IconExclamationCircle.svelte";

    type Props = {
        video: SavedVideoItem;
    };

    let { video }: Props = $props();

    let folderMenuOpen = $state(false);
    let isRemoving = $state(false);
    let folderPopoverEl: HTMLElement | undefined = $state();
    let folderButtonEl: HTMLButtonElement | undefined = $state();

    let runtime = $derived($savedVideoRuntime[video.id]);
    let downloads = $derived(video.downloads ?? []);
    let downloadedQualityKeys = $derived(new Set(downloads.map((d) => d.qualityKey)));
    let isBusy = $derived(
        Boolean(runtime && ["picking", "preparing", "downloading"].includes(runtime.status))
    );

    let progressPercent = $derived.by(() => {
        if (!runtime || runtime.status !== "downloading") return 0;
        if (!runtime.totalBytes || runtime.totalBytes <= 0) return 0;
        return Math.min(100, Math.max(0, Math.round(((runtime.receivedBytes || 0) / runtime.totalBytes) * 100)));
    });

    $effect(() => {
        if (!$queueVisible || downloads.length === 0) {
            folderMenuOpen = false;
        }
    });

    const formatDuration = (seconds?: number) => {
        if (!seconds || !Number.isFinite(seconds)) return "";
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        const s = Math.floor(seconds % 60);
        if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
        return `${m}:${String(s).padStart(2, "0")}`;
    };

    const toggleFolderMenu = async () => {
        if (folderMenuOpen) {
            folderMenuOpen = false;
            return;
        }
        folderMenuOpen = true;
        await reconcileSavedDownloads(video.id);
    };

    const openSavedLocation = (filePath: string) => {
        getDesktopBridge()?.openFolder?.(filePath);
    };

    const handleWindowClick = (event: MouseEvent) => {
        if (!folderMenuOpen) return;
        const target = event.target as Node | null;
        if (!target) return;
        if (folderPopoverEl?.contains(target) || folderButtonEl?.contains(target)) {
            return;
        }
        folderMenuOpen = false;
    };

    const handleWindowKeydown = (event: KeyboardEvent) => {
        if (folderMenuOpen && event.key === "Escape") {
            folderMenuOpen = false;
        }
    };

    const handleDeleteClick = async () => {
        if (isRemoving) return;
        isRemoving = true;
        try {
            await reconcileSavedDownloads(video.id);
            const currentDownloads =
                get(savedVideos).find((item) => item.id === video.id)?.downloads ?? [];

            if (currentDownloads.length === 0) {
                removeSavedVideo(video.id);
                return;
            }

            folderMenuOpen = false;
            const previewNames = currentDownloads.slice(0, 4).map((d) => d.filename).join(", ");
            const suffix = currentDownloads.length > 4 ? `, +${currentDownloads.length - 4}` : "";

            createDialog({
                id: `confirm-delete-saved-${video.id}`,
                type: "small",
                icon: "warn-red",
                leftAligned: true,
                title: get(t)("queue.saved.delete_confirm.title"),
                bodyText: get(t)("queue.saved.delete_confirm.body"),
                bodySubText: get(t)("queue.saved.delete_confirm.files", {
                    count: currentDownloads.length,
                    value: `${previewNames}${suffix}`,
                }),
                buttons: [
                    {
                        text: get(t)("button.cancel"),
                        main: false,
                        action: () => {},
                    },
                    {
                        text: get(t)("button.delete"),
                        color: "red",
                        main: true,
                        action: async () => {
                            const bridge = getDesktopBridge();
                            const paths = currentDownloads.map((d) => d.filePath);
                            if (bridge?.deleteFiles) {
                                const result = await bridge.deleteFiles(paths);
                                if (!result.ok) {
                                    const failedSet = new Set(result.failed.map((f) => f.filePath));
                                    const deletedPaths = paths.filter((p) => !failedSet.has(p));
                                    pruneVideoDownloadPaths(video.id, deletedPaths);
                                    setTimeout(() => {
                                        createDialog({
                                            id: `delete-failed-${video.id}`,
                                            type: "small",
                                            icon: "warn-red",
                                            leftAligned: true,
                                            title: get(t)("queue.saved.delete_failed.title"),
                                            bodyText: get(t)("queue.saved.delete_failed.body"),
                                            bodySubText: result.failed
                                                .map((f) => `${f.filePath}: ${f.error}`)
                                                .join("\n"),
                                            buttons: [
                                                {
                                                    text: get(t)("button.gotit"),
                                                    main: true,
                                                    action: () => {},
                                                },
                                            ],
                                        });
                                    }, 150);
                                    return;
                                }
                            }
                            removeSavedVideo(video.id);
                        },
                    },
                ],
            });
        } finally {
            isRemoving = false;
        }
    };
</script>

<svelte:window onclick={handleWindowClick} onkeydown={handleWindowKeydown} />

<div
    class="saved-video-item"
    role="listitem"
    class:queue-hidden={!$queueVisible}
>
    <div class="saved-video-header">
        <div class="saved-video-icon">
            {#if video.downloadMode === "audio"}
                <IconMusic />
            {:else}
                <IconMovie />
            {/if}
        </div>
        <div class="saved-video-meta">
            <div class="saved-video-title" title={video.title}>
                {video.title}
            </div>
            <div class="saved-video-subtitle">
                <span>{video.service}</span>
                {#if video.author}
                    <span>•</span>
                    <span class="saved-video-author">{video.author}</span>
                {/if}
                {#if video.duration}
                    <span>•</span>
                    <span>{formatDuration(video.duration)}</span>
                {/if}
            </div>
        </div>
    </div>

    <div class="quality-row">
        <div class="quality-list">
            {#each video.qualities as option (option.id)}
                {@const isActive = runtime?.qualityId === option.id}
                {@const isDownloaded = downloadedQualityKeys.has(option.id)}
                <button
                    class="button elevated quality-chip"
                    class:active-chip={isActive && isBusy}
                    class:downloaded-chip={isDownloaded && !(isActive && isBusy)}
                    disabled={isBusy}
                    tabindex={!$queueVisible ? -1 : undefined}
                    title={option.approxSize
                        ? `${option.label}${option.resolution ? ` (${option.resolution})` : ""} • ~${formatFileSize(option.approxSize)}`
                        : `${option.label}${option.resolution ? ` (${option.resolution})` : ""}`}
                    onclick={() => downloadSavedQuality(video, option)}
                >
                    <span>{option.label}</span>
                    {#if option.approxSize}
                        <span class="quality-size">{formatFileSize(option.approxSize)}</span>
                    {/if}
                </button>
            {/each}
        </div>

        <div class="item-actions">
            {#if downloads.length > 0}
                <button
                    bind:this={folderButtonEl}
                    class="button elevated open-folder-btn"
                    class:folder-active={folderMenuOpen}
                    aria-label={$t("queue.saved.files_button", { count: downloads.length })}
                    aria-expanded={folderMenuOpen}
                    title={$t("queue.saved.files_button", { count: downloads.length })}
                    tabindex={!$queueVisible ? -1 : undefined}
                    onclick={toggleFolderMenu}
                >
                    {#if folderMenuOpen}
                        <IconFolderOpen />
                    {:else}
                        <IconFolder />
                    {/if}
                    {#if downloads.length > 1}
                        <span class="folder-count">{downloads.length}</span>
                    {/if}
                </button>
            {/if}

            <button
                class="button elevated delete-video-button"
                aria-label={$t("queue.saved.remove_aria")}
                title={$t("queue.saved.remove_title")}
                disabled={isRemoving}
                tabindex={!$queueVisible ? -1 : undefined}
                onclick={handleDeleteClick}
            >
                <IconX />
            </button>
        </div>
    </div>

    {#if folderMenuOpen}
        <div
            bind:this={folderPopoverEl}
            class="saved-files-popover"
            role="region"
            aria-label={$t("queue.saved.files_header")}
        >
            <div class="saved-files-popover-header">
                <IconFolderOpen />
                <span>{$t("queue.saved.files_header")}</span>
            </div>
            {#if downloads.length === 0}
                <div class="saved-files-empty">{$t("queue.saved.files_empty")}</div>
            {:else}
                <div class="saved-files-list">
                    {#each downloads as dl (dl.filePath)}
                        <button
                            class="button downloaded-file-row"
                            title={dl.filePath}
                            tabindex={!$queueVisible ? -1 : undefined}
                            onclick={() => openSavedLocation(dl.filePath)}
                        >
                            <span class="downloaded-file-quality">
                                {dl.codec ? `${dl.label} · ${dl.codec}` : dl.label}
                            </span>
                            <span class="downloaded-file-name">{dl.filename}</span>
                            <span class="downloaded-file-open" title={$t("queue.saved.files_open_hint")}>
                                <IconExternalLink />
                            </span>
                        </button>
                    {/each}
                </div>
            {/if}
        </div>
    {/if}

    {#if runtime && runtime.status !== "idle"}
        <div class="saved-status-area">
            {#if runtime.status === "downloading"}
                <div class="saved-progress-track">
                    <div
                        class="saved-progress-fill"
                        class:indeterminate={!runtime.totalBytes}
                        style="width: {runtime.totalBytes ? progressPercent : 35}%"
                    ></div>
                </div>
            {/if}

            <div
                class="saved-status-line"
                class:error={runtime.status === "error"}
                class:done={runtime.status === "done"}
            >
                <div class="saved-status-icon" class:spinning={isBusy}>
                    {#if runtime.status === "done"}
                        <IconCheck />
                    {:else if runtime.status === "error"}
                        <IconExclamationCircle />
                    {:else}
                        <IconLoader2 />
                    {/if}
                </div>

                <div class="saved-status-text">
                    {#if runtime.status === "picking"}
                        {$t("queue.saved.picking", { quality: runtime.qualityLabel || "" })}
                    {:else if runtime.status === "preparing"}
                        {$t("queue.saved.preparing", { quality: runtime.qualityLabel || "" })}
                    {:else if runtime.status === "downloading"}
                        {$t("queue.saved.downloading", { quality: runtime.qualityLabel || "" })}
                        {#if runtime.totalBytes && runtime.totalBytes > 0}
                            {progressPercent}% · {formatFileSize(runtime.receivedBytes || 0)} / {formatFileSize(runtime.totalBytes)}
                        {:else}
                            {formatFileSize(runtime.receivedBytes || 0)}
                        {/if}
                    {:else if runtime.status === "done"}
                        {$t("queue.saved.done", {
                            quality: runtime.qualityLabel || "",
                            value: runtime.savedFilename || $t("queue.saved.done_default"),
                        })}
                    {:else if runtime.status === "error"}
                        {runtime.errorText || $t("queue.saved.download_failed")}
                    {/if}
                </div>
            </div>
        </div>
    {/if}
</div>

<style>
    .saved-video-item {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 10px 0;
        border-bottom: 1.5px var(--button-elevated) solid;
        width: 100%;
    }

    .saved-video-item:first-child {
        padding-top: 2px;
    }

    .saved-video-item:last-child {
        padding-bottom: 16px;
        border-bottom: none;
    }

    .saved-video-header {
        display: flex;
        flex-direction: row;
        align-items: flex-start;
        gap: 8px;
    }

    .saved-video-icon {
        display: flex;
        padding-top: 2px;
        color: var(--secondary);
        flex-shrink: 0;
    }

    .saved-video-icon :global(svg) {
        width: 17px;
        height: 17px;
        stroke-width: 1.6px;
    }

    .saved-video-meta {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
        flex: 1;
    }

    .saved-video-title {
        font-size: 13px;
        font-weight: 500;
        color: var(--secondary);
        line-height: 1.35;
        display: -webkit-box;
        line-clamp: 2;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
        word-break: break-word;
    }

    .saved-video-subtitle {
        display: flex;
        flex-direction: row;
        align-items: center;
        gap: 5px;
        font-size: 11px;
        color: var(--gray);
        min-width: 0;
    }

    .saved-video-author {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .quality-row {
        display: flex;
        flex-direction: row;
        align-items: flex-start;
        justify-content: space-between;
        gap: 8px;
    }

    .quality-list {
        display: flex;
        flex-direction: row;
        flex-wrap: wrap;
        gap: 5px;
        flex: 1;
        min-width: 0;
    }

    .quality-chip {
        padding: 4px 8px;
        font-size: 11.5px;
        border-radius: 7px;
        gap: 4px;
        line-height: 1.2;
    }

    .quality-chip.active-chip {
        background-color: var(--blue);
        color: var(--white);
    }

    .quality-chip.downloaded-chip {
        box-shadow: 0 0 0 1px var(--green) inset;
    }

    .quality-chip:disabled {
        opacity: 0.65;
    }

    .quality-size {
        font-size: 10px;
        opacity: 0.72;
    }

    .item-actions {
        display: flex;
        flex-direction: row;
        align-items: center;
        gap: 5px;
        flex-shrink: 0;
    }

    .open-folder-btn {
        padding: 5px 6px;
        border-radius: 7px;
        gap: 4px;
        flex-shrink: 0;
        color: var(--secondary);
    }

    .open-folder-btn.folder-active {
        background-color: var(--blue);
        color: var(--white);
    }

    .open-folder-btn :global(svg) {
        width: 15px;
        height: 15px;
        stroke-width: 1.9px;
    }

    .folder-count {
        font-size: 10.5px;
        font-weight: 600;
        line-height: 1;
    }

    .delete-video-button {
        padding: 5px;
        border-radius: 7px;
        flex-shrink: 0;
        color: var(--medium-red);
    }

    .delete-video-button :global(svg) {
        width: 15px;
        height: 15px;
        stroke-width: 2px;
    }

    .saved-files-popover {
        align-self: flex-end;
        width: 100%;
        display: flex;
        flex-direction: column;
        gap: 5px;
        padding: 8px;
        border-radius: 10px;
        background: var(--popup-bg);
        border: 1px solid var(--popup-stroke);
        box-shadow: 0 6px 18px rgba(0, 0, 0, 0.14);
    }

    .saved-files-popover-header {
        display: flex;
        flex-direction: row;
        align-items: center;
        gap: 5px;
        font-size: 11px;
        font-weight: 600;
        color: var(--gray);
        padding: 0 2px;
    }

    .saved-files-popover-header :global(svg) {
        width: 13px;
        height: 13px;
        stroke-width: 1.8px;
    }

    .saved-files-list {
        display: flex;
        flex-direction: column;
        gap: 4px;
        max-height: 160px;
        overflow-y: auto;
    }

    .downloaded-file-row {
        display: flex;
        flex-direction: row;
        align-items: center;
        justify-content: flex-start;
        gap: 7px;
        width: 100%;
        padding: 6px 8px;
        border-radius: 7px;
        background: var(--button);
        box-shadow: var(--button-box-shadow);
        text-align: left;
        font-size: 11.5px;
    }

    .downloaded-file-row:hover {
        background: var(--button-hover);
    }

    .downloaded-file-quality {
        flex-shrink: 0;
        padding: 2px 6px;
        border-radius: 5px;
        background: var(--button-elevated);
        color: var(--secondary);
        font-size: 10.5px;
        font-weight: 600;
        white-space: nowrap;
    }

    .downloaded-file-name {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--secondary);
    }

    .downloaded-file-open {
        display: flex;
        flex-shrink: 0;
        color: var(--gray);
    }

    .downloaded-file-open :global(svg) {
        width: 13px;
        height: 13px;
        stroke-width: 1.8px;
    }

    .saved-files-empty {
        font-size: 11px;
        color: var(--gray);
        padding: 4px 2px;
    }

    .saved-status-area {
        display: flex;
        flex-direction: column;
        gap: 5px;
    }

    .saved-progress-track {
        width: 100%;
        height: 4px;
        border-radius: 999px;
        background-color: var(--button-elevated);
        overflow: hidden;
    }

    .saved-progress-fill {
        height: 100%;
        background-color: var(--blue);
        transition: width 0.15s ease;
    }

    .saved-progress-fill.indeterminate {
        animation: saved-indeterminate 1.2s infinite ease-in-out;
    }

    @keyframes saved-indeterminate {
        0% { transform: translateX(-100%); }
        100% { transform: translateX(300%); }
    }

    .saved-status-line {
        display: flex;
        flex-direction: row;
        align-items: center;
        gap: 6px;
        font-size: 11.5px;
        color: var(--gray);
    }

    .saved-status-line.done {
        color: var(--green);
    }

    .saved-status-line.error {
        color: var(--medium-red);
    }

    .saved-status-icon {
        display: flex;
        flex-shrink: 0;
    }

    .saved-status-icon :global(svg) {
        width: 15px;
        height: 15px;
        stroke-width: 2px;
    }

    .saved-status-icon.spinning :global(svg) {
        animation: spinner 0.7s infinite linear;
    }

    .saved-status-text {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .queue-hidden .quality-chip,
    .queue-hidden .delete-video-button,
    .queue-hidden .open-folder-btn,
    .queue-hidden .saved-files-popover {
        visibility: hidden;
    }
</style>
