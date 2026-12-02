import { readable } from "svelte/store";
import type { Optional } from "./types/generic";
import { browser } from "$app/environment";

export type VersionResponse = {
    commit: string;
    branch: string;
    remote: string;
    version: string;
    upstreamVersion?: string;
    desktopVersion?: string;
    upstreamRepo?: string;
}

export const version = readable<Optional<VersionResponse>>(
    undefined,
    (set) => {
        if (!browser) return;

        fetch('/version.json')
            .then(r => r.json())
            .then(set)
            .catch(() => {})
    }
)
