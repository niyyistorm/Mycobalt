import { env } from "../../config.js";
import { resolveRedirectingURL } from "../url.js";

const cachedID = {
    version: "",
    id: "",
};

async function findClientID() {
    try {
        const sc = await fetch("https://soundcloud.com/").then((r) => r.text()).catch(() => {});
        const scVersion = String(sc.match(/<script>window\.__sc_version="[0-9]{10}"<\/script>/)[0].match(/[0-9]{10}/));

        if (cachedID.version === scVersion && cachedID.id) {
            return cachedID.id;
        }

        let clientid = sc.match(/"hydratable"\s*:\s*"apiClient"\s*,\s*"data"\s*:\s*\{\s*"id"\s*:\s*"([^"]+)"/)?.[1];
        if (!clientid) {
            const scripts = sc.matchAll(/<script.+src="(.+)">/g);

            for (const script of scripts) {
                const url = script[1];

                if (!url?.startsWith("https://a-v2.sndcdn.com/")) {
                    continue;
                }

                const scrf = await fetch(url).then((r) => r.text()).catch(() => {});
                const id = scrf?.match(/,client_id:"([A-Za-z0-9]{32})",/);

                if (id && id.length >= 2) {
                    clientid = id[1];
                    break;
                }
            }
        }

        if (clientid) {
            cachedID.version = scVersion;
            cachedID.id = clientid;
        }

        return clientid;
    } catch {}
}

function parsePresetBitrate(preset) {
    const match = String(preset || "").match(/(\d+)k/i);
    return match ? Number(match[1]) : 0;
}

const findBestForPreset = (transcodings, preset) => {
    const matches = [];
    for (const entry of transcodings) {
        const protocol = entry?.format?.protocol;

        if (entry?.snipped || protocol?.includes("encrypted")) {
            continue;
        }

        if (entry?.preset?.startsWith(`${preset}_`)) {
            matches.push(entry);
        }
    }

    if (!matches.length) return undefined;

    matches.sort((a, b) => {
        const aProg = a?.format?.protocol === "progressive" ? 1 : 0;
        const bProg = b?.format?.protocol === "progressive" ? 1 : 0;
        if (bProg !== aProg) return bProg - aProg;
        return parsePresetBitrate(b.preset) - parsePresetBitrate(a.preset);
    });

    return matches[0];
};

const findFallbackTranscoding = (transcodings) => {
    const usable = transcodings.filter((entry) => {
        const protocol = entry?.format?.protocol;
        return entry?.url && !entry.snipped && !protocol?.includes("encrypted");
    });

    if (!usable.length) return undefined;

    usable.sort((a, b) => {
        const aProg = a?.format?.protocol === "progressive" ? 1 : 0;
        const bProg = b?.format?.protocol === "progressive" ? 1 : 0;
        if (bProg !== aProg) return bProg - aProg;
        return parsePresetBitrate(b.preset) - parsePresetBitrate(a.preset);
    });

    return usable[0];
};

async function resolveSoundCloudTrack(obj) {
    const clientId = await findClientID();
    if (!clientId) return { error: "fetch.fail" };

    let link;
    let params = { ...obj };

    if (params.shortLink) {
        params = {
            ...params,
            ...(await resolveRedirectingURL(`https://on.soundcloud.com/${params.shortLink}`)),
        };
    }

    if (params.author && params.song) {
        link = `https://soundcloud.com/${params.author}/${params.song}`;
        if (params.accessKey) {
            link += `/s-${params.accessKey}`;
        }
    }

    if (!link && params.shortLink) return { error: "fetch.short_link" };
    if (!link) return { error: "link.unsupported" };

    const resolveURL = new URL("https://api-v2.soundcloud.com/resolve");
    resolveURL.searchParams.set("url", link);
    resolveURL.searchParams.set("client_id", clientId);

    const json = await fetch(resolveURL).then((r) => r.json()).catch(() => {});
    if (!json) return { error: "fetch.fail" };

    if (json.duration > env.durationLimit * 1000) {
        return { error: "content.too_long" };
    }

    if (json.policy === "BLOCK") {
        return { error: "content.region" };
    }

    if (json.policy === "SNIP") {
        return { error: "content.paid" };
    }

    if (!Array.isArray(json.media?.transcodings) || json.media.transcodings.length === 0) {
        return { error: "fetch.empty" };
    }

    return { clientId, json };
}

export async function extractSoundCloudFormats(obj) {
    const resolved = await resolveSoundCloudTrack(obj);
    if (resolved.error) return { error: resolved.error };

    const { json } = resolved;
    const transcodings = json.media.transcodings;
    const hasStream = Boolean(
        findBestForPreset(transcodings, "opus")
        || findBestForPreset(transcodings, "mp3")
        || findBestForPreset(transcodings, "aac")
        || findBestForPreset(transcodings, "abr")
        || findFallbackTranscoding(transcodings)
    );
    if (!hasStream) return { error: "fetch.empty" };

    return {
        service: "soundcloud",
        title: json.title?.trim() || `soundcloud_${json.id}`,
        author: json.user?.username?.trim(),
        duration: json.duration ? Math.round(json.duration / 1000) : undefined,
        qualities: [{
            id: "audio",
            label: "Audio",
            quality: "1080",
            downloadMode: "audio",
        }],
    };
}

export default async function (obj) {
    const resolved = await resolveSoundCloudTrack(obj);
    if (resolved.error) return { error: resolved.error };

    const { clientId, json } = resolved;
    const transcodings = json.media.transcodings;

    let bestAudio = "opus";
    let selectedStream = findBestForPreset(transcodings, "opus");

    const mp3Media = findBestForPreset(transcodings, "mp3");
    if (mp3Media && (obj.format === "mp3" || !selectedStream)) {
        selectedStream = mp3Media;
        bestAudio = "mp3";
    }

    if (!selectedStream) {
        const aacMedia = findBestForPreset(transcodings, "aac");
        if (aacMedia) {
            selectedStream = aacMedia;
            bestAudio = "m4a";
        }
    }

    if (!selectedStream) {
        const abrMedia = findBestForPreset(transcodings, "abr") || findFallbackTranscoding(transcodings);
        if (abrMedia) {
            selectedStream = abrMedia;
            bestAudio = "m4a";
        }
    }

    if (!selectedStream) {
        return { error: "fetch.empty" };
    }

    const fileUrl = new URL(selectedStream.url);
    fileUrl.searchParams.set("client_id", clientId);
    if (json.track_authorization) {
        fileUrl.searchParams.set("track_authorization", json.track_authorization);
    }

    const file = await fetch(fileUrl)
        .then(async (r) => new URL((await r.json()).url))
        .catch(() => {});

    if (!file) return { error: "fetch.empty" };

    const artist = json.user?.username?.trim();
    const fileMetadata = {
        title: json.title?.trim(),
        album: json.publisher_metadata?.album_title?.trim(),
        artist,
        album_artist: artist,
        composer: json.publisher_metadata?.writer_composer?.trim(),
        genre: json.genre?.trim(),
        date: json.display_date?.trim().slice(0, 10),
        copyright: json.license?.trim(),
    };

    let cover;
    if (json.artwork_url) {
        const coverUrl = json.artwork_url.replace(/-large/, "-t1080x1080");
        const testCover = await fetch(coverUrl)
            .then((r) => r.status === 200)
            .catch(() => {});

        if (testCover) {
            cover = coverUrl;
        }
    }

    const isHLS = selectedStream?.format?.protocol === "hls" || file.pathname.endsWith(".m3u8");

    return {
        urls: file.toString(),
        cover,
        filenameAttributes: {
            service: "soundcloud",
            id: json.id,
            ...fileMetadata,
        },
        bestAudio,
        fileMetadata,
        isHLS,
    };
}
