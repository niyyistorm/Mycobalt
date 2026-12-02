import env from "$lib/env";
import API from "$lib/api/api";
import settings from "$lib/state/settings";
import lazySettingGetter from "$lib/settings/lazy-get";

import { get } from "svelte/store";
import { t } from "$lib/i18n/translations";
import { downloadFile, getDesktopBridge } from "$lib/download";
import { createDialog } from "$lib/state/dialogs";
import { downloadButtonState } from "$lib/state/omnibox";
import { createSavePipeline } from "$lib/task-manager/queue";
import { openQueuePopover } from "$lib/state/queue-visibility";
import {
    recordSavedDownload,
    savedVideoRuntime,
    setSavedVideoRuntime,
    upsertSavedVideo,
    type SavedVideoItem,
} from "$lib/state/saved-videos";
import { uuid } from "$lib/util";

import type { CobaltQualityOption, CobaltSaveRequestBody } from "$lib/types/api";

type SavingHandlerArgs = {
    url?: string,
    request?: CobaltSaveRequestBody,
    oldTaskId?: string
}

const buildRequestFromSettings = (url: string): CobaltSaveRequestBody => {
    const getSetting = lazySettingGetter(get(settings));

    return {
        url,

        // not lazy cuz default depends on device capabilities
        localProcessing: get(settings).save.localProcessing,

        alwaysProxy: getSetting("save", "alwaysProxy"),
        downloadMode: getSetting("save", "downloadMode"),

        subtitleLang: getSetting("save", "subtitleLang"),
        filenameStyle: getSetting("save", "filenameStyle"),
        disableMetadata: getSetting("save", "disableMetadata"),

        audioFormat: getSetting("save", "audioFormat"),
        audioBitrate: getSetting("save", "audioBitrate"),
        tiktokFullAudio: getSetting("save", "tiktokFullAudio"),
        youtubeDubLang: getSetting("save", "youtubeDubLang"),
        youtubeBetterAudio: getSetting("save", "youtubeBetterAudio"),

        videoQuality: getSetting("save", "videoQuality"),
        youtubeVideoCodec: getSetting("save", "youtubeVideoCodec"),
        youtubeVideoContainer: getSetting("save", "youtubeVideoContainer"),
        youtubeHLS: env.ENABLE_DEPRECATED_YOUTUBE_HLS ? getSetting("save", "youtubeHLS") : undefined,

        allowH265: getSetting("save", "allowH265"),
        convertGif: getSetting("save", "convertGif"),
    };
};

const showErrorDialog = (errorText: string) => {
    return createDialog({
        id: "save-error",
        type: "small",
        meowbalt: "error",
        buttons: [
            {
                text: get(t)("button.gotit"),
                main: true,
                action: () => {},
            },
        ],
        bodyText: errorText,
    });
};

export const downloadSavedQuality = async (video: SavedVideoItem, option: CobaltQualityOption) => {
    const currentRuntime = get(savedVideoRuntime)[video.id];
    if (currentRuntime && ["picking", "preparing", "downloading"].includes(currentRuntime.status)) {
        return;
    }

    const baseRequest = buildRequestFromSettings(video.url);
    const qualityRequest: CobaltSaveRequestBody = {
        ...baseRequest,
        videoQuality: (option.quality as CobaltSaveRequestBody["videoQuality"]) || baseRequest.videoQuality,
        youtubeVideoCodec: option.codec ?? baseRequest.youtubeVideoCodec,
        allowH265: option.h265 ?? baseRequest.allowH265,
        downloadMode: option.downloadMode ?? video.downloadMode,
    };

    const desktopBridge = getDesktopBridge();
    if (!desktopBridge?.pickDownloadFolder || !desktopBridge?.saveToFolder) {
        return savingHandler({ request: qualityRequest });
    }

    let folderPath: string | null = null;
    try {
        const prefs = await desktopBridge.getDownloadPrefs?.();
        if (prefs && !prefs.alwaysAskFolder && prefs.defaultDownloadFolder) {
            folderPath = prefs.defaultDownloadFolder;
        }
    } catch {}

    if (!folderPath) {
        setSavedVideoRuntime(video.id, {
            status: "picking",
            qualityId: option.id,
            qualityLabel: option.label,
        });

        try {
            folderPath = await desktopBridge.pickDownloadFolder();
        } catch {
            folderPath = null;
        }

        if (!folderPath) {
            setSavedVideoRuntime(video.id, { status: "idle" });
            return;
        }
    }

    setSavedVideoRuntime(video.id, {
        status: "preparing",
        qualityId: option.id,
        qualityLabel: option.label,
        receivedBytes: 0,
        totalBytes: option.approxSize || 0,
    });

    const response = await API.request({
        ...qualityRequest,
        localProcessing: "disabled",
    });

    if (!response) {
        setSavedVideoRuntime(video.id, {
            status: "error",
            qualityId: option.id,
            qualityLabel: option.label,
            errorText: get(t)("error.api.unreachable"),
        });
        return;
    }

    if (response.status === "error") {
        setSavedVideoRuntime(video.id, {
            status: "error",
            qualityId: option.id,
            qualityLabel: option.label,
            errorText: get(t)(response.error.code, response?.error?.context),
        });
        return;
    }

    if (response.status === "picker") {
        setSavedVideoRuntime(video.id, { status: "idle" });
        const buttons = [
            {
                text: get(t)("button.done"),
                main: true,
                action: () => {},
            },
        ];

        if (response.audio) {
            const pickerAudio = response.audio;
            const pickerAudioFilename = response.audioFilename;
            buttons.unshift({
                text: get(t)("button.download.audio"),
                main: false,
                action: () => {
                    downloadFile({
                        url: pickerAudio,
                        filename: pickerAudioFilename,
                        urlType: "tunnel",
                    });
                },
            });
        }

        return createDialog({
            id: "download-picker",
            type: "picker",
            items: response.picker,
            buttons,
        });
    }

    if (response.status !== "tunnel" && response.status !== "redirect") {
        setSavedVideoRuntime(video.id, {
            status: "error",
            qualityId: option.id,
            qualityLabel: option.label,
            errorText: get(t)("error.api.unknown_response"),
        });
        return;
    }

    const taskId = uuid();
    const fallbackTotal = option.approxSize || 0;

    setSavedVideoRuntime(video.id, {
        status: "downloading",
        taskId,
        qualityId: option.id,
        qualityLabel: option.label,
        receivedBytes: 0,
        totalBytes: fallbackTotal,
    });

    const unsubscribe = desktopBridge.onDownloadProgress?.((evt) => {
        if (evt.taskId !== taskId) return;
        const stillExists = get(savedVideoRuntime)[video.id]?.taskId === taskId;
        if (!stillExists) return;

        if (evt.state === "downloading") {
            setSavedVideoRuntime(video.id, {
                status: "downloading",
                taskId,
                qualityId: option.id,
                qualityLabel: option.label,
                receivedBytes: evt.receivedBytes || 0,
                totalBytes: evt.totalBytes && evt.totalBytes > 0 ? evt.totalBytes : fallbackTotal,
            });
        }
    });

    try {
        const result = await desktopBridge.saveToFolder({
            taskId,
            url: response.url,
            filename: response.filename,
            folderPath,
        });

        const stillCurrent = get(savedVideoRuntime)[video.id]?.taskId === taskId;
        if (!stillCurrent) return;

        if (result.ok) {
            if (result.filePath) {
                recordSavedDownload(video.id, {
                    qualityKey: option.id,
                    label: option.label,
                    codec: option.codec,
                    filePath: result.filePath,
                    filename: result.filename || response.filename || "video.mp4",
                    downloadedAt: Date.now(),
                });
            }
            setSavedVideoRuntime(video.id, {
                status: "done",
                qualityId: option.id,
                qualityLabel: option.label,
                receivedBytes: result.bytes || 0,
                totalBytes: result.bytes || 0,
                savedPath: result.filePath,
                savedFilename: result.filename,
            });
        } else if (result.cancelled) {
            setSavedVideoRuntime(video.id, { status: "idle" });
        } else {
            setSavedVideoRuntime(video.id, {
                status: "error",
                qualityId: option.id,
                qualityLabel: option.label,
                errorText: result.error || get(t)("queue.saved.download_failed"),
            });
        }
    } catch (e) {
        setSavedVideoRuntime(video.id, {
            status: "error",
            qualityId: option.id,
            qualityLabel: option.label,
            errorText: e instanceof Error ? e.message : get(t)("queue.saved.download_failed"),
        });
    } finally {
        unsubscribe?.();
    }
};

export const savingHandler = async ({ url, request, oldTaskId }: SavingHandlerArgs) => {
    downloadButtonState.set("think");

    if (!request && !url) return;

    const selectedRequest = request || buildRequestFromSettings(url!);

    // When the user submits a link via >> / Enter / Paste (without a pre-built quality request),
    // inspect all available resolutions and persist the video into the Processing Queue list.
    if (!request && url) {
        const formatsResponse = await API.formats(selectedRequest);

        if (!formatsResponse) {
            downloadButtonState.set("error");
            return showErrorDialog(get(t)("error.api.unreachable"));
        }

        if (formatsResponse.status === "error") {
            downloadButtonState.set("error");
            return showErrorDialog(
                get(t)(formatsResponse.error.code, formatsResponse?.error?.context)
            );
        }

        if (formatsResponse.status === "formats" && formatsResponse.qualities?.length) {
            upsertSavedVideo({
                url: selectedRequest.url,
                service: formatsResponse.service,
                title: formatsResponse.title,
                author: formatsResponse.author,
                duration: formatsResponse.duration,
                downloadMode: selectedRequest.downloadMode || "auto",
                qualities: formatsResponse.qualities,
            });

            openQueuePopover();
            downloadButtonState.set("done");
            return;
        }
    }

    const response = await API.request(selectedRequest);

    if (!response) {
        downloadButtonState.set("error");
        return showErrorDialog(get(t)("error.api.unreachable"));
    }

    if (response.status === "error") {
        downloadButtonState.set("error");

        return showErrorDialog(
            get(t)(response.error.code, response?.error?.context)
        );
    }

    if (response.status === "redirect") {
        downloadButtonState.set("done");

        return downloadFile({
            url: response.url,
            filename: response.filename,
            urlType: "redirect",
        });
    }

    if (response.status === "tunnel") {
        downloadButtonState.set("check");

        const probeResult = await API.probeCobaltTunnel(response.url);

        if (probeResult === 200) {
            downloadButtonState.set("done");

            return downloadFile({
                url: response.url,
                filename: response.filename,
                urlType: "tunnel",
            });
        } else {
            downloadButtonState.set("error");
            return showErrorDialog(get(t)("error.tunnel.probe"));
        }
    }

    if (response.status === "local-processing") {
        downloadButtonState.set("done");
        return createSavePipeline(response, selectedRequest, oldTaskId);
    }

    if (response.status === "picker") {
        downloadButtonState.set("done");
        const buttons = [
            {
                text: get(t)("button.done"),
                main: true,
                action: () => { },
            },
        ];

        if (response.audio) {
            const pickerAudio = response.audio;
            const pickerAudioFilename = response.audioFilename;
            buttons.unshift({
                text: get(t)("button.download.audio"),
                main: false,
                action: () => {
                    downloadFile({
                        url: pickerAudio,
                        filename: pickerAudioFilename,
                        urlType: "tunnel",
                    });
                },
            });
        }

        return createDialog({
            id: "download-picker",
            type: "picker",
            items: response.picker,
            buttons,
        });
    }

    downloadButtonState.set("error");
    return showErrorDialog(get(t)("error.api.unknown_response"));
};
