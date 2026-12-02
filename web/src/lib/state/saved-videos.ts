import { browser } from "$app/environment";
import { get, writable } from "svelte/store";
import { uuid } from "$lib/util";
import { getDesktopBridge } from "$lib/download";
import type { CobaltQualityOption } from "$lib/types/api";

const STORAGE_KEY = "cobalt_saved_videos_v1";

export type SavedDownloadRecord = {
    qualityKey: string,
    label: string,
    codec?: string,
    filePath: string,
    filename: string,
    downloadedAt: number,
};

export type SavedVideoItem = {
    id: string,
    url: string,
    service: string,
    title: string,
    author?: string,
    duration?: number,
    downloadMode: "auto" | "audio" | "mute",
    qualities: CobaltQualityOption[],
    addedAt: number,
    downloads?: SavedDownloadRecord[],
};

export type SavedVideoRuntimeState = {
    status: "idle" | "picking" | "preparing" | "downloading" | "done" | "error",
    taskId?: string,
    qualityId?: string,
    qualityLabel?: string,
    receivedBytes?: number,
    totalBytes?: number,
    savedPath?: string,
    savedFilename?: string,
    errorText?: string,
};

const normalizeDownloads = (raw: unknown): SavedDownloadRecord[] | undefined => {
    if (!Array.isArray(raw)) return undefined;
    const valid = raw.filter(
        (entry): entry is SavedDownloadRecord =>
            Boolean(
                entry
                && typeof entry.qualityKey === "string"
                && typeof entry.label === "string"
                && typeof entry.filePath === "string"
                && entry.filePath.trim().length > 0
                && typeof entry.filename === "string"
                && typeof entry.downloadedAt === "number"
            )
    );
    return valid.length > 0 ? valid : undefined;
};

const loadFromStorage = (): SavedVideoItem[] => {
    if (!browser) return [];
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed
            .filter(
                (item): item is SavedVideoItem =>
                    Boolean(item && typeof item.id === "string" && typeof item.url === "string" && Array.isArray(item.qualities))
            )
            .map((item) => ({
                ...item,
                downloads: normalizeDownloads(item.downloads),
            }));
    } catch {
        return [];
    }
};

const persistToStorage = (items: SavedVideoItem[]) => {
    if (!browser) return;
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
    } catch {}
};

export const savedVideos = writable<SavedVideoItem[]>(loadFromStorage());
export const savedVideoRuntime = writable<Record<string, SavedVideoRuntimeState>>({});

export function upsertSavedVideo(input: Omit<SavedVideoItem, "id" | "addedAt" | "downloads">) {
    let entryId = uuid();

    savedVideos.update((items) => {
        const existingIndex = items.findIndex(
            (i) => i.url === input.url && i.downloadMode === input.downloadMode
        );
        const now = Date.now();
        let next: SavedVideoItem[];

        if (existingIndex !== -1) {
            const existing = items[existingIndex];
            entryId = existing.id;
            const updated: SavedVideoItem = {
                ...existing,
                ...input,
                id: existing.id,
                addedAt: now,
                downloads: existing.downloads,
            };
            next = [updated, ...items.filter((_, idx) => idx !== existingIndex)];
        } else {
            const created: SavedVideoItem = {
                ...input,
                id: entryId,
                addedAt: now,
            };
            next = [created, ...items];
        }

        persistToStorage(next);
        return next;
    });

    return entryId;
}

export function recordSavedDownload(id: string, record: SavedDownloadRecord) {
    savedVideos.update((items) => {
        const next = items.map((item) => {
            if (item.id !== id) return item;
            const remaining = (item.downloads || []).filter(
                (dl) => dl.filePath !== record.filePath
            );
            return {
                ...item,
                downloads: [record, ...remaining],
            };
        });
        persistToStorage(next);
        return next;
    });
}

export function pruneVideoDownloadPaths(id: string, removedPaths: string[]) {
    if (removedPaths.length === 0) return;
    const removedSet = new Set(removedPaths);

    savedVideos.update((items) => {
        const next = items.map((item) => {
            if (item.id !== id || !item.downloads?.length) return item;
            const filtered = item.downloads.filter((dl) => !removedSet.has(dl.filePath));
            return {
                ...item,
                downloads: filtered.length > 0 ? filtered : undefined,
            };
        });
        persistToStorage(next);
        return next;
    });
}

export async function reconcileSavedDownloads(videoId?: string): Promise<boolean> {
    if (!browser) return false;
    const bridge = getDesktopBridge();
    if (!bridge?.checkFilesExist) return false;

    const currentItems = get(savedVideos);
    const pathsToCheck: string[] = [];

    for (const item of currentItems) {
        if (videoId && item.id !== videoId) continue;
        for (const dl of item.downloads || []) {
            if (dl.filePath) pathsToCheck.push(dl.filePath);
        }
    }

    const uniquePaths = Array.from(new Set(pathsToCheck));
    if (uniquePaths.length === 0) return false;

    let existsMap: Record<string, boolean>;
    try {
        existsMap = await bridge.checkFilesExist(uniquePaths);
    } catch {
        return false;
    }

    if (!existsMap || typeof existsMap !== "object") return false;

    let changed = false;
    savedVideos.update((items) => {
        const next = items.map((item) => {
            if (videoId && item.id !== videoId) return item;
            if (!item.downloads?.length) return item;

            const filtered = item.downloads.filter((dl) => {
                if (!(dl.filePath in existsMap)) return true;
                return existsMap[dl.filePath] === true;
            });

            if (filtered.length !== item.downloads.length) {
                changed = true;
                return {
                    ...item,
                    downloads: filtered.length > 0 ? filtered : undefined,
                };
            }
            return item;
        });

        if (changed) {
            persistToStorage(next);
        }
        return changed ? next : items;
    });

    return changed;
}

if (browser) {
    setTimeout(() => {
        void reconcileSavedDownloads();
    }, 0);
}

export function removeSavedVideo(id: string) {
    let activeTaskId: string | undefined;

    savedVideoRuntime.update((map) => {
        activeTaskId = map[id]?.taskId;
        const copy = { ...map };
        delete copy[id];
        return copy;
    });

    if (activeTaskId) {
        getDesktopBridge()?.cancelFolderDownload?.(activeTaskId);
    }

    savedVideos.update((items) => {
        const next = items.filter((item) => item.id !== id);
        persistToStorage(next);
        return next;
    });
}

export function setSavedVideoRuntime(id: string, state: SavedVideoRuntimeState) {
    savedVideoRuntime.update((map) => ({
        ...map,
        [id]: state,
    }));
}
