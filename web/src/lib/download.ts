import { get } from "svelte/store";

import settings from "$lib/state/settings";

import { device } from "$lib/device";
import { t } from "$lib/i18n/translations";
import { createDialog } from "$lib/state/dialogs";

import type { DialogInfo } from "$lib/types/dialog";
import type { CobaltFileUrlType } from "$lib/types/api";

export type DesktopDownloadProgress = {
    taskId: string,
    state: "downloading" | "done" | "error" | "cancelled",
    receivedBytes?: number,
    totalBytes?: number,
    filePath?: string,
    filename?: string,
    error?: string,
}

export type DesktopDownloadPrefs = {
    defaultDownloadFolder: string | null,
    alwaysAskFolder: boolean,
    lastDownloadFolder: string | null,
}

export type MyCobaltDesktopBridge = {
    isDesktop?: boolean,
    downloadUrl?: (url: string, filename?: string) => void,
    pickDownloadFolder?: () => Promise<string | null>,
    saveToFolder?: (payload: {
        taskId: string,
        url: string,
        filename?: string,
        folderPath: string,
    }) => Promise<{
        ok: boolean,
        cancelled?: boolean,
        filePath?: string,
        filename?: string,
        bytes?: number,
        error?: string,
    }>,
    cancelFolderDownload?: (taskId: string) => void,
    openFolder?: (filePath: string) => void,
    checkFilesExist?: (filePaths: string[]) => Promise<Record<string, boolean>>,
    deleteFiles?: (filePaths: string[]) => Promise<{
        ok: boolean,
        deleted: string[],
        failed: { filePath: string, error: string }[],
    }>,
    getAppInfo?: () => Promise<{ appVersion: string, productName: string }>,
    getDownloadPrefs?: () => Promise<DesktopDownloadPrefs>,
    pickDefaultDownloadFolder?: () => Promise<DesktopDownloadPrefs>,
    setAlwaysAskFolder?: (alwaysAsk: boolean) => Promise<DesktopDownloadPrefs>,
    clearDefaultDownloadFolder?: () => Promise<DesktopDownloadPrefs>,
    onDownloadProgress?: (cb: (data: DesktopDownloadProgress) => void) => () => void,
}

type DownloadFileParams = {
    url?: string,
    file?: File,
    filename?: string,
    urlType?: CobaltFileUrlType,
}

type SavingDialogParams = {
    url?: string,
    file?: File,
    filename?: string,
    body?: string,
    urlType?: CobaltFileUrlType,
}

export const getDesktopBridge = (): MyCobaltDesktopBridge | undefined => {
    if (typeof window === "undefined") return undefined;
    return (window as Window & { myCobaltDesktop?: MyCobaltDesktopBridge }).myCobaltDesktop;
}

const openSavingDialog = ({ url, file, filename, body, urlType }: SavingDialogParams) => {
    const dialogData: DialogInfo = {
        type: "saving",
        id: "saving",
        file,
        url,
        filename,
        urlType,
    }
    if (body) dialogData.bodyText = body;

    createDialog(dialogData)
}

export const openFile = (file: File) => {
    const a = document.createElement("a");
    const url = URL.createObjectURL(file);

    a.href = url;
    a.download = file.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export const shareFile = async (file: File) => {
    return await navigator?.share({
        files: [ file ],
    });
}

export const openURL = (url: string, hasDialog = false, filename?: string) => {
    if (!['http:', 'https:'].includes(new URL(url).protocol)) {
        return alert('error: invalid url!');
    }

    const desktopBridge = getDesktopBridge();
    if (desktopBridge?.downloadUrl) {
        desktopBridge.downloadUrl(url, filename);
        return;
    }

    const open = window.open(url, "_blank", "noopener,noreferrer");

    /* if new tab got blocked by user agent, show a saving dialog */
    if (!open && !hasDialog) {
        return openSavingDialog({
            url,
            filename,
            body: get(t)("dialog.saving.blocked")
        });
    }
}

export const shareURL = async (url: string) => {
    return await navigator?.share({ url });
}

export const copyURL = async (url: string) => {
    return await navigator?.clipboard?.writeText(url);
}

export const downloadFile = ({ url, file, filename, urlType }: DownloadFileParams) => {
    if (!url && !file) throw new Error("attempted to download void");

    const pref = get(settings).save.savingMethod;
    const hasDesktopDownload = Boolean(getDesktopBridge()?.downloadUrl);

    if (pref === "ask") {
        return openSavingDialog({ url, file, filename, urlType });
    }

    /*
        user actions (such as invoke share, open new tab) have expiration.
        in webkit, for example, that timeout is 5 seconds.
        https://github.com/WebKit/WebKit/blob/b838f8bb/Source/WebCore/page/LocalDOMWindow.cpp#L167

        navigator.userActivation.isActive makes sure that we're still able to
        invoke an action without the user agent interrupting it.
        if not, we show a saving dialog for user to re-invoke that action.

        if browser is old or doesn't support this API, we just assume that it expired.
    */
    if (!navigator?.userActivation?.isActive && !(hasDesktopDownload && pref === "download")) {
        return openSavingDialog({
            url,
            file,
            filename,
            body: get(t)("dialog.saving.timeout"),
            urlType
        });
    }

    try {
        if (file) {
            // 256mb cuz ram limit per tab is 384mb,
            // and other stuff (such as libav) might have used some ram too
            const iosFileShareSizeLimit = 1024 * 1024 * 256;

            // this is required because we can't share big files
            // on ios due to a very low ram limit
            if (device.is.iOS) {
                if (file.size < iosFileShareSizeLimit) {
                    return shareFile(file);
                } else {
                    return openFile(file);
                }
            }

            if (pref === "share" && device.supports.share) {
                return shareFile(file);
            } else if (pref === "download") {
                return openFile(file);
            }
        }

        if (url) {
            if (pref === "share" && device.supports.share) {
                return shareURL(url);
            } else if (pref === "download" && device.supports.directDownload
                    && !(device.is.iOS && urlType === "redirect")) {
                return openURL(url, false, filename);
            } else if (pref === "copy" && !file) {
                return copyURL(url);
            }
        }
    } catch { /* catch & ignore */ }

    return openSavingDialog({ url, file, filename, urlType });
}
