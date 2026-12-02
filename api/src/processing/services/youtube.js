import HLS from "hls-parser";
import ivm from "isolated-vm";

import { fetch, Request } from "undici";
import { Innertube, Platform, Session } from "youtubei.js";

import { env } from "../../config.js";
import { getCookie } from "../cookie/manager.js";
import { getYouTubeSession } from "../helpers/youtube-session.js";
import { getHeaders } from "../../stream/shared.js";

// https://github.com/LuanRT/YouTube.js/pull/1052
Platform.shim.eval = async (data) => {
  const isolate = new ivm.Isolate();

  try {
    const context = await isolate.createContext();
    const code = `(() => { ${data.output} })()`;
    const script = await isolate.compileScript(code);
    return await script.run(context, { copy: true, timeout: 5000 });
  } finally {
    isolate.dispose();
  }
}

const PLAYER_REFRESH_PERIOD = 1000 * 60 * 15; // ms

let innertube, lastRefreshedAt;

const codecList = {
    h264: {
        videoCodec: "avc1",
        audioCodec: "mp4a",
        container: "mp4"
    },
    av1: {
        videoCodec: "av01",
        audioCodec: "opus",
        container: "webm"
    },
    vp9: {
        videoCodec: "vp9",
        audioCodec: "opus",
        container: "webm"
    }
}

const hlsCodecList = {
    h264: {
        videoCodec: "avc1",
        audioCodec: "mp4a",
        container: "mp4"
    },
    vp9: {
        videoCodec: "vp09",
        audioCodec: "mp4a",
        container: "webm"
    }
}

const clientsWithNoCipher = ['IOS', 'ANDROID', 'YTSTUDIO_ANDROID', 'YTMUSIC_ANDROID', 'VISIONOS'];

const videoQualities = [144, 240, 360, 480, 720, 1080, 1440, 2160, 4320];

const cloneInnertube = async (customFetch, useSession) => {
    const shouldRefreshPlayer = lastRefreshedAt + PLAYER_REFRESH_PERIOD < new Date();

    const rawCookie = getCookie('youtube');
    const cookie = rawCookie?.toString();

    const sessionTokens = getYouTubeSession();
    const retrieve_player = Boolean(sessionTokens || cookie);

    if (useSession && env.ytSessionServer && !sessionTokens?.potoken) {
        throw "no_session_tokens";
    }

    if (!innertube || shouldRefreshPlayer) {
        let player_id;
        if (env.ytPlayerIds) {
            player_id = env.ytPlayerIds[
                Math.floor(Math.random() * env.ytPlayerIds.length)
            ];
        }

        innertube = await Innertube.create({
            fetch: customFetch,
            retrieve_player,
            cookie,
            po_token: useSession ? sessionTokens?.potoken : undefined,
            visitor_data: useSession ? sessionTokens?.visitor_data : undefined,
            player_id,
        });
        lastRefreshedAt = +new Date();
    }

    const session = new Session(
        innertube.session.context,
        innertube.session.api_key,
        innertube.session.api_version,
        innertube.session.account_index,
        innertube.session.config_data,
        innertube.session.player,
        cookie,
        customFetch ?? innertube.session.http.fetch,
        innertube.session.cache,
        sessionTokens?.potoken
    );

    const yt = new Innertube(session);
    return yt;
}

const getHlsVariants = async (hlsManifest, dispatcher) => {
    if (!hlsManifest) {
        return { error: "youtube.no_hls_streams" };
    }

    const fetchedHlsManifest =
        await fetch(hlsManifest, { dispatcher })
            .then(r => r.status === 200 ? r.text() : undefined)
            .catch(() => {});

    if (!fetchedHlsManifest) {
        return { error: "youtube.no_hls_streams" };
    }

    const variants = HLS.parse(fetchedHlsManifest).variants.sort(
        (a, b) => Number(b.bandwidth) - Number(a.bandwidth)
    );

    if (!variants || variants.length === 0) {
        return { error: "youtube.no_hls_streams" };
    }

    return variants;
}

const getSubtitles = async (info, dispatcher, subtitleLang) => {
    const preferredCap = info.captions.caption_tracks.find(caption =>
        caption.kind !== 'asr' && caption.language_code.startsWith(subtitleLang)
    );

    const captionsUrl = preferredCap?.base_url;
    if (!captionsUrl) return;

    if (!captionsUrl.includes("exp=xpe")) {
        let url = new URL(captionsUrl);
        url.searchParams.set('fmt', 'vtt');

        return {
            url: url.toString(),
            language: preferredCap.language_code,
        }
    }

    // if we have exp=xpe in the url, then captions are
    // locked down and can't be accessed without a yummy potoken,
    // so instead we just use subtitles from HLS

    const hlsVariants = await getHlsVariants(
        info.streaming_data.hls_manifest_url,
        dispatcher
    );
    if (hlsVariants?.error) return;

    // all variants usually have the same set of subtitles
    const hlsSubtitles = hlsVariants[0]?.subtitles;
    if (!hlsSubtitles?.length) return;

    const preferredHls = hlsSubtitles.find(
        subtitle => subtitle.language.startsWith(subtitleLang)
    );

    if (!preferredHls) return;

    const fetchedHlsSubs =
        await fetch(preferredHls.uri, { dispatcher })
            .then(r => r.status === 200 ? r.text() : undefined)
            .catch(() => {});

    const parsedSubs = HLS.parse(fetchedHlsSubs);
    if (!parsedSubs) return;

    return {
        url: parsedSubs.segments[0]?.uri,
        language: preferredHls.language,
    }
}

const probeStreamUrl = async (url, dispatcher) => {
    if (!url) return false;
    try {
        const res = await fetch(url, {
            method: 'HEAD',
            headers: getHeaders('youtube'),
            dispatcher,
            signal: AbortSignal.timeout(4000),
        });
        const len = res.headers.get('content-length');
        return res.status === 200 && len !== '0';
    } catch {
        return false;
    }
};

const extractMetadata = (basicInfo, subtitles) => {
    const fileMetadata = {
        title: basicInfo.title.trim(),
        artist: basicInfo.author.replace("- Topic", "").trim()
    };

    if (basicInfo?.short_description?.startsWith("Provided to YouTube by")) {
        const descItems = basicInfo.short_description.split("\n\n", 5);

        if (descItems.length === 5) {
            fileMetadata.album = descItems[2];
            fileMetadata.copyright = descItems[3];
            if (descItems[4].startsWith("Released on:")) {
                fileMetadata.date = descItems[4].replace("Released on: ", '').trim();
            }
        }
    }

    if (subtitles) {
        fileMetadata.sublanguage = subtitles.language;
    }

    return fileMetadata;
};

const fetchCover = async (id, basicInfo, dispatcher) => {
    let cover = `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`;
    const testMaxCover = await fetch(cover, { dispatcher })
        .then(r => r.status === 200)
        .catch(() => {});

    if (!testMaxCover) {
        cover = basicInfo.thumbnail?.[0]?.url;
    }

    return cover;
};

const getBasicInfoForClient = async (yt, id, innertubeClient) => {
    let info;
    try {
        info = await yt.getBasicInfo(id, { client: innertubeClient });
    } catch (e) {
        if (e?.info) {
            let errorInfo;
            try { errorInfo = JSON.parse(e?.info); } catch {}

            if (errorInfo?.reason === "This video is private") {
                return { error: "content.video.private" };
            }
            if (["INVALID_ARGUMENT", "UNAUTHENTICATED"].includes(errorInfo?.error?.status)) {
                return { error: "youtube.api_error" };
            }
        }

        if (e?.message === "This video is unavailable") {
            return { error: "content.video.unavailable" };
        }

        return { error: "fetch.fail" };
    }

    if (!info) return { error: "fetch.fail" };

    const playability = info.playability_status;
    const basicInfo = info.basic_info;

    switch (playability.status) {
        case "LOGIN_REQUIRED":
            if (playability.reason?.endsWith("bot")) {
                return { error: "youtube.login" };
            }
            if (playability.reason?.endsWith("age") || playability.reason?.endsWith("inappropriate for some users.")) {
                return { error: "content.video.age" };
            }
            if (playability?.error_screen?.reason?.text === "Private video") {
                return { error: "content.video.private" };
            }
            break;

        case "UNPLAYABLE":
            if (playability?.reason?.endsWith("request limit.")) {
                return { error: "fetch.rate" };
            }
            if (playability?.error_screen?.subreason?.text?.endsWith("in your country")) {
                return { error: "content.video.region" };
            }
            if (playability?.error_screen?.reason?.text === "Private video") {
                return { error: "content.video.private" };
            }
            break;

        case "AGE_VERIFICATION_REQUIRED":
            return { error: "content.video.age" };
    }

    if (playability.status !== "OK") {
        return { error: "content.video.unavailable" };
    }

    if (basicInfo.is_live) {
        return { error: "content.video.live" };
    }

    if (basicInfo.duration > env.durationLimit) {
        return { error: "content.too_long" };
    }

    // return a critical error if returned video is "Video Not Available"
    // or a similar stub by youtube
    if (basicInfo.id !== id) {
        return {
            error: "fetch.fail",
            critical: true
        };
    }

    return { info };
};

const extractProgressiveFallback = async (o, info, innertubeClient, yt) => {
    const muxedFormats = (info.streaming_data?.formats || [])
        .filter(f => f.has_video && f.has_audio && f.content_length && !f.drm_families)
        .sort((a, b) => Number(b.height || 0) - Number(a.height || 0) || Number(b.bitrate || 0) - Number(a.bitrate || 0));

    for (const fmt of muxedFormats) {
        let url = fmt.url;
        if ((!clientsWithNoCipher.includes(innertubeClient) || !url) && yt?.session?.player) {
            try {
                url = await fmt.decipher(yt.session.player);
            } catch {
                url = fmt.url;
            }
        }
        if (!url) continue;

        const reachable = await probeStreamUrl(url, o.dispatcher);
        if (!reachable) continue;

        const basicInfo = info.basic_info;
        const fileMetadata = extractMetadata(basicInfo);
        const filenameAttributes = {
            service: "youtube",
            id: o.id,
            title: fileMetadata.title,
            author: fileMetadata.artist,
            youtubeDubName: false,
        };
        const originalRequest = {
            ...o,
            dispatcher: undefined,
            itag: { video: fmt.itag, audio: fmt.itag },
            innertubeClient,
        };

        if (o.isAudioOnly) {
            const cover = await fetchCover(o.id, basicInfo, o.dispatcher);
            return {
                type: "audio",
                isAudioOnly: true,
                urls: url,
                filenameAttributes,
                fileMetadata,
                bestAudio: "m4a",
                isHLS: false,
                originalRequest,
                cover,
                cropCover: basicInfo.author.endsWith("- Topic"),
            };
        }

        filenameAttributes.resolution = `${fmt.width}x${fmt.height}`;
        filenameAttributes.extension = o.container === "auto" ? "mp4" : o.container;
        filenameAttributes.qualityLabel = `${Math.min(fmt.height || 360, fmt.width || 360)}p`;
        filenameAttributes.youtubeFormat = "h264";

        return {
            type: o.isAudioMuted ? "mute" : "proxy",
            urls: url,
            filenameAttributes,
            fileMetadata,
            isHLS: false,
            originalRequest,
        };
    }

    return null;
};

const normalizeQuality = res => {
    const shortestSide = Math.min(res.height, res.width);
    return videoQualities.find(qual => qual >= shortestSide);
};

const sortAdaptiveFormats = (adaptiveFormats, itag) => {
    const sorted_formats = {
        h264: { video: [], audio: [], bestVideo: undefined, bestAudio: undefined },
        vp9: { video: [], audio: [], bestVideo: undefined, bestAudio: undefined },
        av1: { video: [], audio: [], bestVideo: undefined, bestAudio: undefined },
    };

    const checkFormat = (format, pCodec) => format.content_length &&
        (format.mime_type.includes(codecList[pCodec].videoCodec)
            || format.mime_type.includes(codecList[pCodec].audioCodec));

    [...adaptiveFormats].sort((a, b) =>
        Number(b.bitrate) - Number(a.bitrate)
    ).forEach(format => {
        Object.keys(codecList).forEach(yCodec => {
            const matchingItag = slot => !itag?.[slot] || itag[slot] === format.itag;
            const sorted = sorted_formats[yCodec];
            if (!checkFormat(format, yCodec)) return;

            if (format.has_video && matchingItag('video')) {
                sorted.video.push(format);
                if (!sorted.bestVideo)
                    sorted.bestVideo = format;
            }

            if (format.has_audio && matchingItag('audio')) {
                sorted.audio.push(format);
                if (!sorted.bestAudio)
                    sorted.bestAudio = format;
            }
        });
    });

    return sorted_formats;
};

const pickAudioTrack = (sortedCodec, dubLang) => {
    let audio = sortedCodec.bestAudio;
    let dubbedLanguage;

    if (audio?.audio_track && !audio?.is_original) {
        audio = sortedCodec.audio.find(i => i?.is_original) || audio;
    }

    if (dubLang) {
        const dubbedAudio = sortedCodec.audio.find(i =>
            i.language?.startsWith(dubLang) && i.audio_track
        );

        if (dubbedAudio && !dubbedAudio?.is_original) {
            audio = dubbedAudio;
            dubbedLanguage = dubbedAudio.language;
        }
    }

    return { audio, dubbedLanguage };
};

const createYoutubeClient = async (dispatcher, useSession) => {
    return cloneInnertube(
        (input, init) => {
            const url = typeof input === 'string'
                ? new URL(input)
                : input instanceof URL
                    ? input
                    : new URL(input.url);

            const request = new Request(
                url,
                input instanceof Platform.shim.Request
                    ? input : undefined
            );

            return fetch(request, {
                ...init,
                dispatcher
            });
        },
        useSession
    );
};

const resolveCodecUrl = async (format, innertubeClient, innertube) => {
    if (!format) return undefined;
    if (!clientsWithNoCipher.includes(innertubeClient) && innertube) {
        return await format.decipher(innertube.session.player);
    }
    return format.url;
};

export async function extractYouTubeFormats(o) {
    const preferredCodec = o.codec || "h264";
    const pinnedClient = o.innertubeClient || env.customInnertubeClient;
    const candidateClients = pinnedClient ? [pinnedClient] : ["VISIONOS", "IOS"];

    let yt;
    try {
        yt = await createYoutubeClient(o.dispatcher, false);
    } catch (e) {
        if (e.message?.endsWith("decipher algorithm")) {
            return { error: "youtube.decipher" };
        }
        return { error: "fetch.fail" };
    }

    let lastFailure = null;
    const progressiveInfos = [];

    for (const innertubeClient of candidateClients) {
        const basicResult = await getBasicInfoForClient(yt, o.id, innertubeClient);
        if (basicResult.error) {
            lastFailure = basicResult;
            if (basicResult.critical || ["content.video.private", "content.video.unavailable", "content.video.age", "content.video.live", "content.too_long", "content.video.region"].includes(basicResult.error)) {
                return basicResult;
            }
            continue;
        }

        const info = basicResult.info;
        const basicInfo = info.basic_info;
        if (info.streaming_data?.formats?.length) {
            progressiveInfos.push({ info, innertubeClient });
        }

        const adaptiveFormats = info.streaming_data?.adaptive_formats || [];
        const sorted_formats = sortAdaptiveFormats(adaptiveFormats);
        const title = basicInfo.title.trim();
        const author = basicInfo.author.replace("- Topic", "").trim();
        const duration = Number(basicInfo.duration) || undefined;

        if (o.isAudioOnly) {
            const codecOrder = [preferredCodec, "vp9", "h264", "av1"];
            for (const c of codecOrder) {
                const { audio } = pickAudioTrack(sorted_formats[c], o.dubLang);
                if (!audio || audio.drm_families) continue;
                const url = await resolveCodecUrl(audio, innertubeClient, yt);
                if (!await probeStreamUrl(url, o.dispatcher)) continue;
                return {
                    service: "youtube",
                    title,
                    author,
                    duration,
                    qualities: [{
                        id: "audio",
                        label: "Audio",
                        quality: "1080",
                        codec: c,
                        approxSize: Number(audio.content_length) || undefined,
                        downloadMode: "audio",
                    }],
                };
            }
            lastFailure = { error: "fetch.fail" };
            continue;
        }

        const codecPriority = Array.from(new Set([preferredCodec, "h264", "vp9", "av1"]));
        const byQuality = new Map();

        for (const q of [...videoQualities].sort((a, b) => b - a)) {
            for (const c of codecPriority) {
                const vid = sorted_formats[c].video.find(i =>
                    !i.drm_families && normalizeQuality({ width: i.width, height: i.height }) === q
                );
                const { audio } = pickAudioTrack(sorted_formats[c], o.dubLang);
                if (!vid || !audio || audio.drm_families) continue;

                const fps = Number(vid.fps) || 30;
                const label = fps >= 50 ? `${q}p${fps}` : `${q}p`;
                const vidSize = Number(vid.content_length) || 0;
                const audSize = Number(audio.content_length) || 0;

                byQuality.set(q, {
                    id: `${q}p-${c}`,
                    label,
                    resolution: `${vid.width}x${vid.height}`,
                    quality: String(q),
                    codec: c,
                    fps,
                    approxSize: vidSize + audSize || undefined,
                    downloadMode: o.isAudioMuted ? "mute" : "auto",
                    _probePair: [vid, audio],
                });
                break;
            }
        }

        const candidates = [...byQuality.values()];
        if (candidates.length === 0) {
            lastFailure = { error: "youtube.no_matching_format" };
            continue;
        }

        const [sampleVid, sampleAud] = candidates[0]._probePair;
        const [vUrl, aUrl] = await Promise.all([
            resolveCodecUrl(sampleVid, innertubeClient, yt),
            resolveCodecUrl(sampleAud, innertubeClient, yt),
        ]);
        const [vOk, aOk] = await Promise.all([
            probeStreamUrl(vUrl, o.dispatcher),
            probeStreamUrl(aUrl, o.dispatcher),
        ]);

        if (!vOk || !aOk) {
            console.warn(`[youtube:formats] ${o.id} probe failed on ${innertubeClient}`);
            lastFailure = { error: "fetch.fail" };
            continue;
        }

        return {
            service: "youtube",
            title,
            author,
            duration,
            qualities: candidates.map(({ _probePair, ...rest }) => rest),
        };
    }

    if (!pinnedClient) {
        if (!progressiveInfos.some(p => p.innertubeClient === "ANDROID")) {
            const androidBasic = await getBasicInfoForClient(yt, o.id, "ANDROID");
            if (androidBasic.info?.streaming_data?.formats?.length) {
                progressiveInfos.push({ info: androidBasic.info, innertubeClient: "ANDROID" });
            }
        }

        for (const { info, innertubeClient } of progressiveInfos) {
            const muxedFormats = (info.streaming_data?.formats || [])
                .filter(f => f.has_video && f.has_audio && f.content_length && !f.drm_families)
                .sort((a, b) => Number(b.height || 0) - Number(a.height || 0));

            const qualities = [];
            for (const fmt of muxedFormats) {
                const url = await resolveCodecUrl(fmt, innertubeClient, yt);
                if (!await probeStreamUrl(url, o.dispatcher)) continue;
                const q = normalizeQuality({ width: fmt.width, height: fmt.height }) || Number(fmt.height) || 360;
                qualities.push({
                    id: o.isAudioOnly ? "audio" : `${q}p-h264`,
                    label: o.isAudioOnly ? "Audio" : `${q}p`,
                    resolution: `${fmt.width}x${fmt.height}`,
                    quality: String(q),
                    codec: "h264",
                    fps: Number(fmt.fps) || 30,
                    approxSize: Number(fmt.content_length) || undefined,
                    downloadMode: o.isAudioOnly ? "audio" : (o.isAudioMuted ? "mute" : "auto"),
                });
            }

            if (qualities.length > 0) {
                const basicInfo = info.basic_info;
                return {
                    service: "youtube",
                    title: basicInfo.title.trim(),
                    author: basicInfo.author.replace("- Topic", "").trim(),
                    duration: Number(basicInfo.duration) || undefined,
                    qualities,
                };
            }
        }
    }

    return lastFailure || { error: "youtube.no_matching_format" };
}

export default async function (o) {
    const quality = o.quality === "max" ? 9000 : Number(o.quality);

    let useHLS = o.youtubeHLS;
    const pinnedClient = o.innertubeClient || env.customInnertubeClient;

    // HLS playlists from the iOS/visionOS client don't contain the av1 video format.
    if (useHLS && o.codec === "av1") {
        useHLS = false;
    }

    // iOS/visionOS clients already cover <=1080p (and visionOS covers >1080p);
    // use session client only when configured and specifically requested or needed
    let useSession = Boolean(
        env.ytSessionServer && !pinnedClient && !useHLS && !o.subtitleLang
        && (quality > 1080 && o.codec !== "h264" && o.codec !== "vp9")
    );

    const candidateClients = pinnedClient
        ? [pinnedClient]
        : useSession
            ? [env.ytSessionInnertubeClient || "WEB_EMBEDDED", "VISIONOS", "IOS"]
            : ["VISIONOS", "IOS"];

    let yt;
    try {
        yt = await createYoutubeClient(o.dispatcher, useSession);
    } catch (e) {
        if (e === "no_session_tokens") {
            return { error: "youtube.no_session_tokens" };
        } else if (e.message?.endsWith("decipher algorithm")) {
            return { error: "youtube.decipher" }
        } else if (e.message?.includes("refresh access token")) {
            return { error: "youtube.token_expired" }
        } else throw e;
    }

    let lastFailure = null;
    const progressiveInfos = [];

    for (const innertubeClient of candidateClients) {
        const basicResult = await getBasicInfoForClient(yt, o.id, innertubeClient);
        if (basicResult.error) {
            lastFailure = basicResult;
            if (basicResult.critical || ["content.video.private", "content.video.unavailable", "content.video.age", "content.video.live", "content.too_long", "content.video.region"].includes(basicResult.error)) {
                return basicResult;
            }
            continue;
        }

        const info = basicResult.info;
        const basicInfo = info.basic_info;

        if (info.streaming_data?.formats?.length) {
            progressiveInfos.push({ info, innertubeClient });
        }

        let video, audio, subtitles, dubbedLanguage,
            codec = o.codec || "h264", itag = o.itag;

        if (useHLS) {
            const variants = await getHlsVariants(
                info.streaming_data?.hls_manifest_url,
                o.dispatcher
            );

            if (variants?.error) {
                lastFailure = variants;
                continue;
            }

            const matchHlsCodec = codecs => (
                codecs.includes(hlsCodecList[codec].videoCodec)
            );

            const best = variants.find(i => matchHlsCodec(i.codecs));

            const preferred = variants.find(i =>
                matchHlsCodec(i.codecs) && normalizeQuality(i.resolution) === quality
            );

            let selected = preferred || best;

            if (!selected) {
                codec = "h264";
                selected = variants.find(i => matchHlsCodec(i.codecs));
            }

            if (!selected) {
                lastFailure = { error: "youtube.no_matching_format" };
                continue;
            }

            audio = selected.audio.find(i => i.isDefault);

            // some videos (mainly those with AI dubs) don't have any tracks marked as default
            // why? god knows, but we assume that a default track is marked as such in the title
            if (!audio) {
                audio = selected.audio.find(i => i.name.endsWith("original"));
            }

            if (o.dubLang) {
                const dubbedAudio = selected.audio.find(i =>
                    i.language?.startsWith(o.dubLang)
                );

                if (dubbedAudio && !dubbedAudio.isDefault) {
                    dubbedLanguage = dubbedAudio.language;
                    audio = dubbedAudio;
                }
            }

            selected.audio = [];
            selected.subtitles = [];
            video = selected;
        } else {
            const adaptiveFormats = info.streaming_data?.adaptive_formats || [];
            const sorted_formats = sortAdaptiveFormats(adaptiveFormats, itag);

            const noBestMedia = (targetCodec = codec) => {
                const vid = sorted_formats[targetCodec]?.bestVideo;
                const aud = sorted_formats[targetCodec]?.bestAudio;
                return (!vid && !o.isAudioOnly) || (!aud && o.isAudioOnly);
            };

            if (noBestMedia()) {
                if (codec === "av1") codec = "vp9";
                else if (codec === "vp9") codec = "av1";

                // if there's no higher quality fallback, then use h264
                if (noBestMedia()) codec = "h264";
            }

            if (noBestMedia()) {
                lastFailure = { error: "youtube.no_matching_format" };
                continue;
            }

            const qual = (i) => {
                return normalizeQuality({
                    width: i.width,
                    height: i.height,
                });
            };

            if (!o.isAudioOnly && !itag?.video) {
                const codecOrder = Array.from(new Set([codec, "h264", "vp9", "av1"]));
                const currentBestQ = sorted_formats[codec].bestVideo ? qual(sorted_formats[codec].bestVideo) : 0;

                if (quality === 9000) {
                    let bestCodec = codec;
                    let maxQ = currentBestQ;
                    for (const c of codecOrder) {
                        if (noBestMedia(c)) continue;
                        const q = qual(sorted_formats[c].bestVideo);
                        if (q > maxQ) {
                            maxQ = q;
                            bestCodec = c;
                        }
                    }
                    codec = bestCodec;
                } else if (!sorted_formats[codec].video.some(i => qual(i) === quality)) {
                    for (const c of codecOrder) {
                        if (noBestMedia(c)) continue;
                        if (sorted_formats[c].video.some(i => qual(i) === quality)) {
                            codec = c;
                            break;
                        }
                    }
                }
            }

            ({ audio, dubbedLanguage } = pickAudioTrack(sorted_formats[codec], o.dubLang));

            if (!o.isAudioOnly) {
                const bestQuality = qual(sorted_formats[codec].bestVideo);
                const useBestQuality = quality >= bestQuality;

                video = useBestQuality
                    ? sorted_formats[codec].bestVideo
                    : sorted_formats[codec].video.find(i => qual(i) === quality);

                if (!video) video = sorted_formats[codec].bestVideo;
            }

            if (o.subtitleLang && !o.isAudioOnly && info.captions?.caption_tracks?.length) {
                const videoSubtitles = await getSubtitles(info, o.dispatcher, o.subtitleLang);
                if (videoSubtitles) {
                    subtitles = videoSubtitles;
                }
            }
        }

        if (video?.drm_families || audio?.drm_families) {
            return { error: "youtube.drm" };
        }

        const fileMetadata = extractMetadata(basicInfo, subtitles);
        const filenameAttributes = {
            service: "youtube",
            id: o.id,
            title: fileMetadata.title,
            author: fileMetadata.artist,
            youtubeDubName: dubbedLanguage || false,
        };

        itag = {
            video: video?.itag,
            audio: audio?.itag
        };

        const originalRequest = {
            ...o,
            dispatcher: undefined,
            itag,
            innertubeClient
        };

        if (audio && o.isAudioOnly) {
            let bestAudio = codec === "h264" ? "m4a" : "opus";
            let urls = audio.url;

            if (useHLS) {
                bestAudio = "mp3";
                urls = audio.uri;
            }

            if (!clientsWithNoCipher.includes(innertubeClient) && innertube) {
                urls = await audio.decipher(innertube.session.player);
            }

            if (!useHLS && !await probeStreamUrl(urls, o.dispatcher)) {
                console.warn(`[youtube] ${o.id} audio stream probe failed on client ${innertubeClient}`);
                lastFailure = { error: "fetch.fail" };
                continue;
            }

            const cover = await fetchCover(o.id, basicInfo, o.dispatcher);

            return {
                type: "audio",
                isAudioOnly: true,
                urls,
                filenameAttributes,
                fileMetadata,
                bestAudio,
                isHLS: useHLS,
                originalRequest,

                cover,
                cropCover: basicInfo.author.endsWith("- Topic"),
            };
        }

        if (video && audio) {
            let resolution;

            if (useHLS) {
                resolution = normalizeQuality(video.resolution);
                filenameAttributes.resolution = `${video.resolution.width}x${video.resolution.height}`;
                filenameAttributes.extension = o.container === "auto" ? hlsCodecList[codec].container : o.container;

                video = video.uri;
                audio = audio.uri;
            } else {
                resolution = normalizeQuality({
                    width: video.width,
                    height: video.height,
                });

                filenameAttributes.resolution = `${video.width}x${video.height}`;
                filenameAttributes.extension = o.container === "auto" ? codecList[codec].container : o.container;

                if (!clientsWithNoCipher.includes(innertubeClient) && innertube) {
                    video = await video.decipher(innertube.session.player);
                    audio = await audio.decipher(innertube.session.player);
                } else {
                    video = video.url;
                    audio = audio.url;
                }

                const [videoOk, audioOk] = await Promise.all([
                    probeStreamUrl(video, o.dispatcher),
                    probeStreamUrl(audio, o.dispatcher),
                ]);

                if (!videoOk || !audioOk) {
                    console.warn(`[youtube] ${o.id} stream probe failed on client ${innertubeClient} (video=${videoOk}, audio=${audioOk})`);
                    lastFailure = { error: "fetch.fail" };
                    continue;
                }
            }

            filenameAttributes.qualityLabel = `${resolution}p`;
            filenameAttributes.youtubeFormat = codec;

            return {
                type: "merge",
                urls: [
                    video,
                    audio,
                ],
                subtitles: subtitles?.url,
                filenameAttributes,
                fileMetadata,
                isHLS: useHLS,
                originalRequest
            };
        }

        lastFailure = { error: "youtube.no_matching_format" };
    }

    // Last-resort progressive fallback (e.g. ANDROID muxed itag 18) if all adaptive streams failed
    if (!useHLS && !pinnedClient) {
        if (!progressiveInfos.some(p => p.innertubeClient === "ANDROID")) {
            const androidBasic = await getBasicInfoForClient(yt, o.id, "ANDROID");
            if (androidBasic.info?.streaming_data?.formats?.length) {
                progressiveInfos.push({ info: androidBasic.info, innertubeClient: "ANDROID" });
            }
        }

        for (const { info, innertubeClient } of progressiveInfos) {
            const fallback = await extractProgressiveFallback(o, info, innertubeClient, yt);
            if (fallback) {
                console.warn(`[youtube] ${o.id} falling back to progressive stream from ${innertubeClient}`);
                return fallback;
            }
        }
    }

    return lastFailure || { error: "youtube.no_matching_format" };
}
