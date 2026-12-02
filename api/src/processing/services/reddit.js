import { resolveRedirectingURL } from "../url.js";
import { genericUserAgent, env } from "../../config.js";
import { getCookie, updateCookieValues } from "../cookie/manager.js";

async function getAccessToken() {
    const cookie = await getCookie("reddit");
    if (!cookie) return;

    const values = cookie.values(),
        needRefresh = !values.access_token
            || !values.expiry
            || Number(values.expiry) < new Date().getTime();
    if (!needRefresh) return values.access_token;

    const data = await fetch("https://www.reddit.com/api/v1/access_token", {
        method: "POST",
        headers: {
            authorization: `Basic ${Buffer.from(
                [values.client_id, values.client_secret].join(":")
            ).toString("base64")}`,
            "content-type": "application/x-www-form-urlencoded",
            "user-agent": genericUserAgent,
            accept: "application/json",
        },
        body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(values.refresh_token)}`,
    }).then((r) => r.json()).catch(() => {});
    if (!data) return;

    const { access_token, refresh_token, expires_in } = data;
    if (!access_token) return;

    updateCookieValues(cookie, {
        ...cookie.values(),
        access_token,
        refresh_token,
        expiry: new Date().getTime() + (expires_in * 1000),
    });

    return access_token;
}

function parseIsoDurationSeconds(iso) {
    if (!iso) return 0;
    const match = String(iso).match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?/i);
    if (!match) return 0;
    return (Number(match[1] || 0) * 3600) + (Number(match[2] || 0) * 60) + Number(match[3] || 0);
}

async function probeAudioUrl(baseOrigin) {
    for (const suffix of ["DASH_AUDIO_128.mp4", "DASH_audio.mp4", "DASH_AUDIO_64.mp4", "audio"]) {
        const candidate = `${baseOrigin}/${suffix}`;
        const ok = await fetch(candidate, {
            method: "HEAD",
            headers: { "user-agent": genericUserAgent },
            signal: AbortSignal.timeout(6000),
        }).then((r) => r.status === 200).catch(() => false);
        if (ok) return candidate;
    }
    return null;
}

async function fetchDashPlaylist(mediaId, dispatcher) {
    const baseOrigin = `https://v.redd.it/${mediaId}`;
    const mpdUrl = `${baseOrigin}/DASHPlaylist.mpd`;
    const mpdRes = await fetch(mpdUrl, {
        headers: { "user-agent": genericUserAgent },
        dispatcher,
        signal: AbortSignal.timeout(10000),
    }).catch(() => null);

    if (!mpdRes || !mpdRes.ok) {
        return null;
    }

    const mpd = await mpdRes.text().catch(() => "");
    if (!mpd) return null;

    const durationMatch = mpd.match(/mediaPresentationDuration="([^"]+)"/i);
    const duration = parseIsoDurationSeconds(durationMatch?.[1]);

    const videoTracks = [];
    const audioTracks = [];

    const repRegex = /<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/gi;
    let match;
    while ((match = repRegex.exec(mpd)) !== null) {
        const attrs = match[1] || "";
        const body = match[2] || "";
        const baseUrl = body.match(/<BaseURL>([^<]+)<\/BaseURL>/i)?.[1]?.trim();
        if (!baseUrl) continue;

        const fullUrl = new URL(baseUrl, `${baseOrigin}/`).toString();
        const bandwidth = Number(attrs.match(/bandwidth="(\d+)"/i)?.[1] || 0);
        const height = Number(attrs.match(/height="(\d+)"/i)?.[1] || 0);
        const width = Number(attrs.match(/width="(\d+)"/i)?.[1] || 0);
        const mime = attrs.match(/mimeType="([^"]+)"/i)?.[1] || "";

        if (mime.startsWith("audio/") || /DASH_audio|DASH_AUDIO/i.test(baseUrl)) {
            audioTracks.push({ url: fullUrl, bandwidth, baseUrl });
        } else {
            const qNum = height || Number(baseUrl.match(/DASH_(\d+)/i)?.[1] || 0);
            videoTracks.push({
                url: fullUrl,
                bandwidth,
                width,
                height: qNum,
                qNum,
                resolution: width > 0 && height > 0 ? `${width}x${height}` : undefined,
            });
        }
    }

    // Deduplicate videos by resolution keeping highest bandwidth
    const byHeight = new Map();
    for (const v of videoTracks) {
        const key = v.qNum || 0;
        const prev = byHeight.get(key);
        if (!prev || v.bandwidth > prev.bandwidth) {
            byHeight.set(key, v);
        }
    }

    const videos = [...byHeight.values()].sort((a, b) => b.qNum - a.qNum);
    audioTracks.sort((a, b) => b.bandwidth - a.bandwidth);

    if (!videos.length) return null;

    let audioUrl = audioTracks[0]?.url || null;
    if (!audioUrl) {
        audioUrl = await probeAudioUrl(baseOrigin);
    }

    return {
        mediaId,
        duration,
        videos,
        audioUrl,
    };
}

async function fetchFromEmbed({ id, sub, user, dispatcher }) {
    const embedUrl = sub
        ? `https://embed.reddit.com/r/${sub}/comments/${id}/`
        : user
            ? `https://embed.reddit.com/user/${user}/comments/${id}/`
            : `https://embed.reddit.com/r/all/comments/${id}/`;

    const res = await fetch(embedUrl, {
        headers: {
            "user-agent": genericUserAgent,
            accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "accept-language": "en-US,en;q=0.9",
        },
        dispatcher,
        signal: AbortSignal.timeout(12000),
    }).catch(() => null);

    if (!res || !res.ok) {
        return { error: "fetch.fail" };
    }

    const html = await res.text().catch(() => "");
    if (!html) {
        return { error: "fetch.fail" };
    }

    const vreddMatch = html.match(/https?:\/\/v\.redd\.it\/([a-zA-Z0-9]+)/);
    if (vreddMatch?.[1]) {
        const dash = await fetchDashPlaylist(vreddMatch[1], dispatcher);
        if (dash) {
            return { kind: "video", dash };
        }
    }

    const gifMatch = html.match(/https?:\/\/i\.redd\.it\/[a-zA-Z0-9._-]+\.gif/i);
    if (gifMatch?.[0]) {
        return { kind: "gif", url: gifMatch[0] };
    }

    return { error: "fetch.empty" };
}

function pickDashVideo(videos, quality) {
    if (!videos?.length) return null;
    const targetQ = quality === "max" ? 9999 : Number(quality);
    if (Number.isFinite(targetQ) && targetQ > 0) {
        const exact = videos.find((v) => v.qNum === targetQ);
        if (exact) return exact;
        const atOrBelow = videos.find((v) => v.qNum <= targetQ);
        if (atOrBelow) return atOrBelow;
    }
    return videos[0];
}

async function resolveRedditMedia(obj) {
    let params = { ...obj };
    const originalShortId = params.shortId;
    const accessToken = await getAccessToken();
    const headers = {
        "user-agent": genericUserAgent,
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
        accept: "application/json",
    };

    if (params.shortId) {
        const resolved = await resolveRedirectingURL(
            `https://www.reddit.com/video/${params.shortId}`,
            obj.dispatcher,
            { "user-agent": genericUserAgent }
        ).catch(() => null);
        if (resolved?.id) {
            params = { ...params, ...resolved };
        }
    }

    if (!params.id && params.shareId) {
        const resolved = await resolveRedirectingURL(
            `https://www.reddit.com/r/${params.sub}/s/${params.shareId}`,
            obj.dispatcher,
            { "user-agent": genericUserAgent }
        ).catch(() => null);
        if (resolved?.id) {
            params = { ...params, ...resolved };
        }
    }

    let sourceId;
    if (params.sub || params.user) {
        sourceId = `${String(params.sub || params.user).toLowerCase()}_${params.id || originalShortId}`;
    } else {
        sourceId = params.id || originalShortId;
    }

    // Fast path for direct v.redd.it short links via DASHPlaylist.mpd
    if (originalShortId) {
        const dash = await fetchDashPlaylist(originalShortId, obj.dispatcher);
        if (dash) {
            if (dash.duration > env.durationLimit) {
                return { error: "content.too_long" };
            }
            return { kind: "video", sourceId, dash };
        }
    }

    if (!params?.id) {
        return { error: "fetch.short_link" };
    }

    // Primary path when OAuth credentials are configured
    if (accessToken) {
        const url = new URL(`https://oauth.reddit.com/comments/${params.id}.json`);
        const json = await fetch(url, { headers, dispatcher: obj.dispatcher })
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null);

        if (Array.isArray(json)) {
            const post = json[0]?.data?.children?.[0]?.data;
            if (post?.url?.endsWith(".gif")) {
                return { kind: "gif", sourceId, url: post.url };
            }
            const rVideo = post?.secure_media?.reddit_video;
            if (rVideo?.fallback_url) {
                if (rVideo.duration > env.durationLimit) {
                    return { error: "content.too_long" };
                }
                const mediaId = rVideo.fallback_url.match(/v\.redd\.it\/([a-zA-Z0-9]+)/)?.[1];
                if (mediaId) {
                    const dash = await fetchDashPlaylist(mediaId, obj.dispatcher);
                    if (dash) {
                        return { kind: "video", sourceId, dash };
                    }
                }
                const videoUrl = rVideo.fallback_url.split("?")[0];
                const audioUrl = await probeAudioUrl(videoUrl.split("/").slice(0, 4).join("/"));
                return {
                    kind: "video",
                    sourceId,
                    dash: {
                        mediaId: params.id,
                        duration: rVideo.duration || 0,
                        videos: [{ url: videoUrl, qNum: rVideo.height || 720, height: rVideo.height || 720 }],
                        audioUrl,
                    },
                };
            }
        }
    }

    // Zero-OAuth path using official embed.reddit.com HTML + v.redd.it DASHPlaylist.mpd
    const embed = await fetchFromEmbed({
        id: params.id,
        sub: params.sub,
        user: params.user,
        dispatcher: obj.dispatcher,
    });

    if (embed.error) return { error: embed.error };

    if (embed.kind === "gif") {
        return { kind: "gif", sourceId, url: embed.url };
    }

    if (embed.dash.duration > env.durationLimit) {
        return { error: "content.too_long" };
    }

    return { kind: "video", sourceId, dash: embed.dash };
}

export async function extractRedditFormats(obj) {
    const resolved = await resolveRedditMedia(obj);
    if (resolved.error) return { error: resolved.error };

    const title = `reddit_${resolved.sourceId}`;

    if (resolved.kind === "gif") {
        return {
            service: "reddit",
            title,
            qualities: [{
                id: "gif",
                label: "GIF",
                quality: "1080",
                downloadMode: "auto",
            }],
        };
    }

    if (obj.isAudioOnly) {
        if (!resolved.dash.audioUrl) {
            return { error: "service.audio_not_supported" };
        }
        return {
            service: "reddit",
            title,
            duration: resolved.dash.duration ? Math.round(resolved.dash.duration) : undefined,
            qualities: [{
                id: "audio",
                label: "Audio",
                quality: "1080",
                downloadMode: "audio",
            }],
        };
    }

    const qualities = resolved.dash.videos.map((v) => ({
        id: `${v.qNum || 720}p`,
        label: v.qNum ? `${v.qNum}p` : "Best",
        resolution: v.resolution,
        quality: String(v.qNum || 720),
        downloadMode: obj.isAudioMuted ? "mute" : "auto",
    }));

    return {
        service: "reddit",
        title,
        duration: resolved.dash.duration ? Math.round(resolved.dash.duration) : undefined,
        qualities,
    };
}

export default async function (obj) {
    const resolved = await resolveRedditMedia(obj);
    if (resolved.error) return { error: resolved.error };

    if (resolved.kind === "gif") {
        return {
            typeId: "redirect",
            urls: resolved.url,
            filename: `reddit_${resolved.sourceId}.gif`,
        };
    }

    const picked = pickDashVideo(resolved.dash.videos, obj.quality);
    if (!picked?.url) {
        return { error: "fetch.empty" };
    }

    if (!resolved.dash.audioUrl) {
        return {
            typeId: "redirect",
            urls: picked.url,
            filename: `reddit_${resolved.sourceId}.mp4`,
        };
    }

    return {
        typeId: "tunnel",
        type: "merge",
        urls: [picked.url, resolved.dash.audioUrl],
        audioFilename: `reddit_${resolved.sourceId}_audio`,
        filename: `reddit_${resolved.sourceId}.mp4`,
    };
}
