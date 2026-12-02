import env from "$lib/env";
import { get } from "svelte/store";
import settings from "$lib/state/settings";
import { getDesktopBridge } from "$lib/download";

export const currentApiURL = () => {
    if (getDesktopBridge()?.isDesktop) {
        return new URL(env.DEFAULT_API!).origin;
    }

    const processingSettings = get(settings).processing;
    const customInstanceURL = processingSettings.customInstanceURL;

    if (processingSettings.enableCustomInstances && customInstanceURL.length > 0) {
        return new URL(customInstanceURL).origin;
    }

    return new URL(env.DEFAULT_API!).origin;
}
