import { env, genericUserAgent } from "../../config.js";
import { resolveRedirectingURL } from "../url.js";

const BILI_REFERER = "https://www.bilibili.com/";
let cachedBuvid = { value: "", expiresAt: 0 };

async function getBuvid3() {
    if (cachedBuvid.value && cachedBuvid.expiresAt > Date.now()) {
        return cachedBuvid.value;
    }

    try {
        const res = await fetch("https://api.bilibili.com/x/frontend/finger/spi", {
            headers: {
                "user-agent": genericUserAgent,
                referer: BILI_REFERER,
            },
            signal: AbortSignal.timeout(10000),
        }).then((r) => r.json());

        const b3 = res?.data?.b_3;
        if (b3) {
            cachedBuvid = {
                value: b3,
                expiresAt: Date.now() + 12 * 60 * 60 * 1000,
            };
            return b3;
        }
    } catch {}

    return cachedBuvid.value || "";
}

function getBiliHeaders(buvid3) {
    return {
        "user-agent": genericUserAgent,
        referer: BILI_REFERER,
        origin: "https://www.bilibili.com",
        ...(buvid3 ? { cookie: `buvid3=${buvid3}` } : {}),
    };
}

function getBestAudio(audioList) {
    return audioList
        ?.filter((a) => a?.baseUrl || a?.base_url || a?.url)
        .map((a) => ({ ...a, baseUrl: a.baseUrl || a.base_url || a.url }))
        .reduce((a, b) => ((a?.bandwidth || 0) > (b?.bandwidth || 0) ? a : b), null);
}

function buildComVideoCandidates(dashVideos) {
    if (!Array.isArray(dashVideos) || dashVideos.length === 0) {
        return [];
    }

    const byKey = new Map();
    for (const v of dashVideos) {
        const baseUrl = v?.baseUrl || v?.base_url || v?.url;
        if (!baseUrl) continue;

        const height = Number(v.height || 0);
        const width = Number(v.width || 0);
        const qNum = height || (width >= 1900 ? 1080 : width >= 1200 ? 720 : width >= 800 ? 480 : 360);
        const codecs = String(v.codecs || "").toLowerCase();
        const isH265 = codecs.startsWith("hev") || codecs.startsWith("hvc");
        const isAv1 = codecs.startsWith("av01");
        if (isAv1) continue; // Keep widely compatible H.264 / H.265 streams

        const codecKey = isH265 ? "h265" : "h264";
        const key = `${qNum}:${codecKey}`;
        const bandwidth = Number(v.bandwidth || 0);
        const prev = byKey.get(key);

        if (!prev || bandwidth > prev.bandwidth) {
            byKey.set(key, {
                qNum,
                width,
                height,
                isH265,
                bandwidth,
                baseUrl,
                resolution: width > 0 && height > 0 ? `${width}x${height}` : undefined,
            });
        }
    }

    return [...byKey.values()].sort((a, b) => {
        if (b.qNum !== a.qNum) return b.qNum - a.qNum;
        return Number(a.isH265) - Number(b.isH265);
    });
}

function pickVideoCandidate(candidates, quality, h265) {
    if (!candidates.length) return null;

    const targetQ = quality === "max" ? 9999 : Number(quality);
    if (Number.isFinite(targetQ) && targetQ > 0) {
        const exactWithCodec = candidates.find((c) => c.qNum === targetQ && c.isH265 === Boolean(h265));
        if (exactWithCodec) return exactWithCodec;

        const exactAny = candidates.find((c) => c.qNum === targetQ);
        if (exactAny) return exactAny;

        const atOrBelow = candidates.find((c) => c.qNum <= targetQ && c.isH265 === Boolean(h265))
            || candidates.find((c) => c.qNum <= targetQ);
        if (atOrBelow) return atOrBelow;
    }

    if (h265) {
        const h265Best = candidates.find((c) => c.isH265);
        if (h265Best) return h265Best;
    }

    return candidates.find((c) => !c.isH265) || candidates[0];
}

async function fetchComData(rawId, partId) {
    const buvid3 = await getBuvid3();
    const headers = getBiliHeaders(buvid3);

    const viewUrl = new URL("https://api.bilibili.com/x/web-interface/view");
    const lowerId = String(rawId || "");
    if (/^av\d+$/i.test(lowerId)) {
        viewUrl.searchParams.set("aid", lowerId.slice(2));
    } else {
        viewUrl.searchParams.set("bvid", lowerId);
    }

    const viewJson = await fetch(viewUrl, {
        headers,
        signal: AbortSignal.timeout(12000),
    }).then((r) => r.json()).catch(() => null);

    if (!viewJson) {
        return { error: "fetch.fail" };
    }
    if (viewJson.code !== 0 || !viewJson.data) {
        return { error: "fetch.empty" };
    }

    const info = viewJson.data;
    const bvid = info.bvid || rawId;
    let cid = info.cid;
    let duration = Number(info.duration || 0);

    if (partId && Array.isArray(info.pages) && info.pages.length > 0) {
        const partNum = Number(partId);
        const pageObj = info.pages.find((p) => Number(p.page) === partNum) || info.pages[partNum - 1];
        if (!pageObj) {
            return { error: "fetch.empty" };
        }
        cid = pageObj.cid;
        if (pageObj.duration) duration = Number(pageObj.duration);
    }

    if (duration > env.durationLimit) {
        return { error: "content.too_long" };
    }

    const playUrl = new URL("https://api.bilibili.com/x/player/playurl");
    playUrl.searchParams.set("bvid", bvid);
    playUrl.searchParams.set("cid", String(cid));
    playUrl.searchParams.set("qn", "112");
    playUrl.searchParams.set("fnval", "16");
    playUrl.searchParams.set("fourk", "1");
    playUrl.searchParams.set("try_look", "1");

    const playJson = await fetch(playUrl, {
        headers,
        signal: AbortSignal.timeout(12000),
    }).then((r) => r.json()).catch(() => null);

    if (!playJson) {
        return { error: "fetch.fail" };
    }
    if (playJson.code !== 0 || !playJson.data) {
        return { error: "fetch.empty" };
    }

    const dash = playJson.data.dash;
    const candidates = buildComVideoCandidates(dash?.video);
    const audio = getBestAudio(dash?.audio);

    if (!candidates.length || !audio) {
        return { error: "fetch.empty" };
    }

    return {
        bvid,
        partId,
        buvid3,
        title: info.title?.trim() || `bilibili_${bvid}`,
        author: info.owner?.name?.trim(),
        duration: duration || undefined,
        candidates,
        audio,
    };
}

async function fetchTvData(id) {
    const url = new URL(
        "https://api.bilibili.tv/intl/gateway/web/playurl"
        + "?s_locale=en_US&platform=web&qn=64&type=0&device=wap"
        + "&tf=0&spm_id=bstar-web.ugc-video-detail.0.0&from_spm_id="
    );

    url.searchParams.set("aid", id);

    const json = await fetch(url, { signal: AbortSignal.timeout(12000) })
        .then((a) => a.json())
        .catch(() => null);

    if (!json) {
        return { error: "fetch.fail" };
    }

    const data = json.data;
    if (!data?.playurl?.video) {
        return { error: "fetch.empty" };
    }

    const rawVideos = data.playurl.video
        .map((s) => s?.video_resource)
        .filter((s) => s?.url && String(s.codecs || "").includes("avc1"));
    const audio = getBestAudio(data.playurl.audio_resource);

    if (!rawVideos.length || !audio) {
        return { error: "fetch.empty" };
    }

    const maxDurationMs = Math.max(...rawVideos.map((v) => Number(v.duration || 0)));
    if (maxDurationMs > env.durationLimit * 1000) {
        return { error: "content.too_long" };
    }

    const bestVideo = rawVideos.reduce((a, b) => ((a?.bandwidth || 0) > (b?.bandwidth || 0) ? a : b));

    return {
        id,
        duration: maxDurationMs ? Math.round(maxDurationMs / 1000) : undefined,
        bestVideo,
        audio,
    };
}

async function resolveShortComId({ comId, comShortLink, partId }) {
    if (!comId && comShortLink) {
        const patternMatch = await resolveRedirectingURL(`https://b23.tv/${comShortLink}`);
        comId = patternMatch?.comId;
        if (!partId && patternMatch?.partId) {
            partId = patternMatch.partId;
        }
    }
    return { comId, partId };
}

export async function extractBilibiliFormats({ comId, tvId, comShortLink, partId, isAudioOnly, isAudioMuted }) {
    const resolved = await resolveShortComId({ comId, comShortLink, partId });
    comId = resolved.comId;
    partId = resolved.partId;

    if (comId) {
        const data = await fetchComData(comId, partId);
        if (data.error) return { error: data.error };

        if (isAudioOnly) {
            return {
                service: "bilibili",
                title: data.title,
                author: data.author,
                duration: data.duration,
                qualities: [{
                    id: "audio",
                    label: "Audio",
                    quality: "1080",
                    downloadMode: "audio",
                }],
            };
        }

        const qualities = data.candidates.map((c) => ({
            id: `${c.qNum}p-${c.isH265 ? "h265" : "h264"}`,
            label: c.isH265 ? `${c.qNum}p · H.265` : `${c.qNum}p`,
            resolution: c.resolution,
            quality: String(c.qNum),
            h265: c.isH265,
            downloadMode: isAudioMuted ? "mute" : "auto",
        }));

        return {
            service: "bilibili",
            title: data.title,
            author: data.author,
            duration: data.duration,
            qualities,
        };
    }

    if (tvId) {
        const data = await fetchTvData(tvId);
        if (data.error) return { error: data.error };

        if (isAudioOnly) {
            return {
                service: "bilibili",
                title: `bilibili_tv_${tvId}`,
                duration: data.duration,
                qualities: [{
                    id: "audio",
                    label: "Audio",
                    quality: "1080",
                    downloadMode: "audio",
                }],
            };
        }

        return {
            service: "bilibili",
            title: `bilibili_tv_${tvId}`,
            duration: data.duration,
            qualities: [{
                id: "best-1080",
                label: "Best",
                quality: "1080",
                downloadMode: isAudioMuted ? "mute" : "auto",
            }],
        };
    }

    return { error: "fetch.fail" };
}

export default async function ({ comId, tvId, comShortLink, partId, quality, h265 }) {
    const resolved = await resolveShortComId({ comId, comShortLink, partId });
    comId = resolved.comId;
    partId = resolved.partId;

    if (comId) {
        const data = await fetchComData(comId, partId);
        if (data.error) return { error: data.error };

        const video = pickVideoCandidate(data.candidates, quality, h265);
        if (!video) return { error: "fetch.empty" };

        let filenameBase = `bilibili_${data.bvid}`;
        if (data.partId) {
            filenameBase += `_${data.partId}`;
        }

        return {
            urls: [video.baseUrl, data.audio.baseUrl],
            audioFilename: `${filenameBase}_audio`,
            filename: video.width && video.height
                ? `${filenameBase}_${video.width}x${video.height}.mp4`
                : `${filenameBase}_${video.qNum}p.mp4`,
            fileMetadata: {
                title: data.title,
                ...(data.author ? { artist: data.author } : {}),
            },
            headers: {
                referer: BILI_REFERER,
                ...(data.buvid3 ? { cookie: `buvid3=${data.buvid3}` } : {}),
            },
        };
    }

    if (tvId) {
        const data = await fetchTvData(tvId);
        if (data.error) return { error: data.error };

        return {
            urls: [data.bestVideo.url, data.audio.baseUrl],
            audioFilename: `bilibili_tv_${tvId}_audio`,
            filename: `bilibili_tv_${tvId}.mp4`,
        };
    }

    return { error: "fetch.fail" };
}
