import Cookie from "../cookie/cookie.js";

import { extract, normalizeURL } from "../url.js";
import { genericUserAgent } from "../../config.js";
import { updateCookie } from "../cookie/manager.js";
import { createStream } from "../../stream/manage.js";
import { convertLanguageCode } from "../../misc/language-codes.js";

const shortDomain = "https://vt.tiktok.com/";
const MOBILE_SAFARI_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

const CACHE_TTL_MS = 150_000; // 2.5 minutes
const MAX_CACHE_ENTRIES = 200;
const RETRY_DELAYS_MS = [0, 350, 800];

const shortLinkCache = new Map();
const detailCache = new Map();
const inflightDetailFetches = new Map();
const sessionCookie = new Cookie({});

const DESKTOP_PAGE_HEADERS = {
    "user-agent": genericUserAgent,
    "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
    "accept-language": "en-US,en;q=0.9",
    "sec-ch-ua": '"Not)A;Brand";v="8", "Chromium";v="138", "Google Chrome";v="138"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    "sec-fetch-dest": "document",
    "sec-fetch-mode": "navigate",
    "sec-fetch-site": "none",
    "sec-fetch-user": "?1",
    "upgrade-insecure-requests": "1",
};

const MOBILE_PAGE_HEADERS = {
    "user-agent": MOBILE_SAFARI_UA,
    "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "accept-language": "en-US,en;q=0.9",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const cloneCookie = (source) => {
    try {
        return new Cookie(source?.values?.() || {});
    } catch {
        return new Cookie({});
    }
};

const mergeIntoSessionCookie = (source) => {
    const vals = source?.values?.();
    if (!vals) return;
    for (const [k, v] of Object.entries(vals)) {
        if (v !== undefined && v !== null && String(v).length > 0) {
            sessionCookie.set(k, v);
        }
    }
};

const pruneCache = (map) => {
    const now = Date.now();
    for (const [k, entry] of map.entries()) {
        if (entry.expiresAt <= now) {
            map.delete(k);
        }
    }
    while (map.size > MAX_CACHE_ENTRIES) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        map.delete(oldestKey);
    }
};

function isWafOrBlockedHtml(status, html) {
    if (status === 403 || status === 429 || status >= 500) return true;
    if (!html || typeof html !== "string") return true;
    return html.includes("SlardarWAF")
        || html.includes("_wafchallengeid")
        || html.includes("Access Denied");
}

function parseDesktopRehydration(html) {
    const marker = '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">';
    const startIdx = html.indexOf(marker);
    if (startIdx === -1) return null;

    const jsonStart = startIdx + marker.length;
    const endIdx = html.indexOf("</script>", jsonStart);
    if (endIdx === -1) return null;

    try {
        const data = JSON.parse(html.slice(jsonStart, endIdx));
        const videoDetail = data?.["__DEFAULT_SCOPE__"]?.["webapp.video-detail"];
        if (!videoDetail) return null;

        if (
            videoDetail.statusMsg
            || (Number(videoDetail.statusCode) && Number(videoDetail.statusCode) !== 0 && !videoDetail.itemInfo?.itemStruct)
        ) {
            return { error: "content.post.unavailable" };
        }

        const detail = videoDetail?.itemInfo?.itemStruct;
        if (!detail) return null;
        return { detail };
    } catch {
        return null;
    }
}

function parseMobileApiData(html) {
    const marker = '<script id="api-data" type="application/json">';
    const startIdx = html.indexOf(marker);
    if (startIdx === -1) return null;

    const jsonStart = startIdx + marker.length;
    const endIdx = html.indexOf("</script>", jsonStart);
    if (endIdx === -1) return null;

    try {
        const data = JSON.parse(html.slice(jsonStart, endIdx));
        const videoDetail = data?.videoDetail;
        if (!videoDetail) return null;

        if (
            videoDetail.statusMsg
            || videoDetail.statusMessage
            || (Number(videoDetail.statusCode) && Number(videoDetail.statusCode) !== 0 && !videoDetail.itemInfo?.itemStruct)
        ) {
            return { error: "content.post.unavailable" };
        }

        const detail = videoDetail?.itemInfo?.itemStruct;
        if (!detail) return null;
        return { detail };
    } catch {
        return null;
    }
}

async function resolveShortLink(obj, activeCookie) {
    const cacheKey = obj.originalUrl || obj.shortLink;
    if (cacheKey && !obj.bypassCache) {
        const cached = shortLinkCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
            return { postId: cached.postId };
        }
    }

    let currentUrl = obj.originalUrl && /^https?:\/\//i.test(obj.originalUrl)
        ? obj.originalUrl
        : `${shortDomain}${obj.shortLink}`;

    for (let hop = 0; hop < 4; hop++) {
        let res;
        try {
            res = await fetch(currentUrl, {
                redirect: "manual",
                signal: AbortSignal.timeout(12000),
                headers: {
                    "user-agent": genericUserAgent.split(" Chrome/1")[0],
                    "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                    "accept-language": "en-US,en;q=0.9",
                    cookie: activeCookie,
                },
            });
        } catch {
            return { error: "fetch.fail" };
        }

        updateCookie(activeCookie, res.headers);
        let nextUrl = res.headers.get("location");

        if (nextUrl) {
            try {
                nextUrl = new URL(nextUrl, currentUrl).toString();
            } catch {
                nextUrl = null;
            }
        }

        if (!nextUrl) {
            const html = await res.text().catch(() => "");
            if (!html && !res.ok) {
                return { error: "fetch.fail" };
            }
            const hrefMatch = html.match(/<a\s+[^>]*href=["'](https?:\/\/[^"']+)["']/i);
            if (hrefMatch?.[1]) {
                nextUrl = hrefMatch[1];
            }
        }

        if (!nextUrl) {
            return { error: "fetch.short_link" };
        }

        try {
            const cleanTarget = nextUrl.split("?")[0];
            const parsed = extract(normalizeURL(cleanTarget));
            if (parsed?.host === "tiktok" && parsed?.patternMatch?.postId) {
                pruneCache(shortLinkCache);
                if (cacheKey) {
                    shortLinkCache.set(cacheKey, {
                        postId: parsed.patternMatch.postId,
                        expiresAt: Date.now() + CACHE_TTL_MS,
                    });
                }
                return { postId: parsed.patternMatch.postId };
            }

            if (parsed?.host === "tiktok" && parsed?.patternMatch?.shortLink && nextUrl !== currentUrl) {
                currentUrl = nextUrl;
                continue;
            }
        } catch {}

        break;
    }

    return { error: "fetch.short_link" };
}

async function fetchTikTokDetailUncached(postId, initialCookie) {
    const pageUrl = `https://www.tiktok.com/@i/video/${postId}`;
    let sawBlock = false;

    for (let attempt = 0; attempt < RETRY_DELAYS_MS.length; attempt++) {
        if (RETRY_DELAYS_MS[attempt] > 0) {
            await sleep(RETRY_DELAYS_MS[attempt]);
        }

        const attemptCookie = attempt === 0 && Object.keys(initialCookie?.values?.() || {}).length > 0
            ? cloneCookie(initialCookie)
            : new Cookie({});

        let res;
        let html = "";
        try {
            res = await fetch(pageUrl, {
                signal: AbortSignal.timeout(15000),
                headers: {
                    ...DESKTOP_PAGE_HEADERS,
                    cookie: attemptCookie,
                },
            });
            updateCookie(attemptCookie, res.headers);
            html = await res.text();
        } catch {
            continue;
        }

        if (isWafOrBlockedHtml(res.status, html)) {
            sawBlock = true;
            // If SlardarWAF challenge persists on the second attempt, fall back to mobile immediately
            if (attempt >= 1 && (html.includes("SlardarWAF") || html.includes("_wafchallengeid"))) {
                break;
            }
            continue;
        }

        const parsed = parseDesktopRehydration(html);
        if (parsed?.error) {
            return { error: parsed.error };
        }
        if (parsed?.detail) {
            mergeIntoSessionCookie(attemptCookie);
            return { detail: parsed.detail, cookie: attemptCookie };
        }
    }

    // Fallback to mobile Safari SSR page (<script id="api-data">) when desktop WAF/CDN blocks
    try {
        const mobileCookie = new Cookie({});
        const mRes = await fetch(pageUrl, {
            signal: AbortSignal.timeout(15000),
            headers: {
                ...MOBILE_PAGE_HEADERS,
                cookie: mobileCookie,
            },
        });
        updateCookie(mobileCookie, mRes.headers);
        const mHtml = await mRes.text();

        if (!isWafOrBlockedHtml(mRes.status, mHtml)) {
            const parsedMobile = parseMobileApiData(mHtml) || parseDesktopRehydration(mHtml);
            if (parsedMobile?.error) {
                return { error: parsedMobile.error };
            }
            if (parsedMobile?.detail) {
                mergeIntoSessionCookie(mobileCookie);
                return { detail: parsedMobile.detail, cookie: mobileCookie };
            }
        } else {
            sawBlock = true;
        }
    } catch {}

    console.warn(`[tiktok] failed extracting post ${postId} (sawBlock=${sawBlock})`);
    return { error: sawBlock ? "fetch.rate" : "fetch.fail" };
}

async function resolveTikTokDetail(obj) {
    const cookie = cloneCookie(sessionCookie);
    let postId = obj.postId;

    if (!postId) {
        const resolved = await resolveShortLink(obj, cookie);
        if (resolved.error) return { error: resolved.error };
        postId = resolved.postId;
    }

    if (!postId) {
        return { error: "fetch.short_link" };
    }

    if (!obj.bypassCache) {
        const cached = detailCache.get(postId);
        if (cached && cached.expiresAt > Date.now()) {
            return {
                postId,
                detail: cached.detail,
                cookie: Cookie.fromString(cached.cookieString || ""),
            };
        }
    }

    let pending = !obj.bypassCache ? inflightDetailFetches.get(postId) : null;
    if (!pending) {
        pending = fetchTikTokDetailUncached(postId, cookie).finally(() => {
            if (inflightDetailFetches.get(postId) === pending) {
                inflightDetailFetches.delete(postId);
            }
        });
        if (!obj.bypassCache) {
            inflightDetailFetches.set(postId, pending);
        }
    }

    const result = await pending;
    if (result.error) {
        return { error: result.error };
    }

    pruneCache(detailCache);
    detailCache.set(postId, {
        detail: result.detail,
        cookieString: result.cookie?.toString?.() || "",
        expiresAt: Date.now() + CACHE_TTL_MS,
    });

    return {
        postId,
        detail: result.detail,
        cookie: result.cookie,
    };
}

function normalizeTikTokQuality(bitrateItem, fallbackWidth = 0, fallbackHeight = 0) {
    const gearMatch = String(bitrateItem?.GearName || "").match(/(?:^|_)(\d{3,4})(?:_|$)/);
    if (gearMatch) {
        return Number(gearMatch[1]);
    }
    const w = Number(bitrateItem?.PlayAddr?.Width || fallbackWidth || 0);
    const h = Number(bitrateItem?.PlayAddr?.Height || fallbackHeight || 0);
    const shortSide = w > 0 && h > 0 ? Math.min(w, h) : (h || w || 0);
    if (shortSide >= 1000) return 1080;
    if (shortSide >= 680) return 720;
    if (shortSide >= 500) return 540;
    if (shortSide >= 420) return 480;
    if (shortSide >= 300) return 360;
    if (shortSide >= 200) return 240;
    return shortSide || 540;
}

function pickStreamUrl(urlList, fallbackUrl) {
    if (Array.isArray(urlList) && urlList.length > 0) {
        const directCdn = urlList.find((u) => typeof u === "string" && !u.includes("/aweme/v1/play/"));
        return directCdn || urlList[0];
    }
    return fallbackUrl;
}

function buildBitrateCandidates(detail) {
    const bitrateInfo = detail?.video?.bitrateInfo;
    if (!Array.isArray(bitrateInfo) || bitrateInfo.length === 0) {
        return [];
    }

    const byKey = new Map();
    for (const entry of bitrateInfo) {
        const url = pickStreamUrl(entry?.PlayAddr?.UrlList);
        if (!url) continue;

        const qNum = normalizeTikTokQuality(entry, detail?.video?.width, detail?.video?.height);
        const isH265 = Boolean(entry?.CodecType?.includes("h265"));
        const key = `${qNum}:${isH265 ? "h265" : "h264"}`;
        const bitrate = Number(entry?.Bitrate || 0);
        const prev = byKey.get(key);

        if (!prev || bitrate > prev.bitrate) {
            const w = Number(entry?.PlayAddr?.Width || 0);
            const h = Number(entry?.PlayAddr?.Height || 0);
            byKey.set(key, {
                qNum,
                isH265,
                bitrate,
                url,
                resolution: w > 0 && h > 0 ? `${w}x${h}` : undefined,
                approxSize: Number(entry?.PlayAddr?.DataSize) || undefined,
            });
        }
    }

    return [...byKey.values()].sort((a, b) => {
        if (b.qNum !== a.qNum) return b.qNum - a.qNum;
        return Number(a.isH265) - Number(b.isH265);
    });
}

function selectPlayAddr(detail, quality, h265) {
    const candidates = buildBitrateCandidates(detail);
    const targetQ = Number(quality);

    if (candidates.length > 0 && Number.isFinite(targetQ) && targetQ > 0) {
        const exactWithCodec = candidates.find((c) => c.qNum === targetQ && c.isH265 === Boolean(h265));
        if (exactWithCodec) return exactWithCodec.url;

        const exactAnyCodec = candidates.find((c) => c.qNum === targetQ);
        if (exactAnyCodec) return exactAnyCodec.url;
    }

    if (h265) {
        const h265Candidate = candidates.find((c) => c.isH265);
        if (h265Candidate) return h265Candidate.url;
    }

    return detail?.video?.playAddr || candidates[0]?.url;
}

export async function extractTikTokFormats(obj) {
    const resolved = await resolveTikTokDetail(obj);
    if (resolved.error) {
        return { error: resolved.error };
    }

    const { postId, detail } = resolved;

    if (detail?.isContentClassified) {
        return { error: "content.post.age" };
    }

    if (!detail?.author) {
        return { error: "fetch.empty" };
    }

    const author = detail.author?.nickname?.trim() || detail.author?.uniqueId;
    const title = detail.desc?.trim() || `TikTok by @${detail.author?.uniqueId || "user"} (${postId})`;
    const duration = Number(detail.video?.duration) || undefined;
    const isImages = Boolean(detail?.imagePost?.images?.length);

    if (obj.isAudioOnly) {
        return {
            service: "tiktok",
            title,
            author,
            duration,
            qualities: [{
                id: "audio",
                label: "Audio",
                quality: "1080",
                downloadMode: "audio",
            }],
        };
    }

    if (isImages) {
        return {
            service: "tiktok",
            title,
            author,
            duration,
            qualities: [{
                id: "photos",
                label: "Photos",
                quality: "1080",
                downloadMode: "auto",
            }],
        };
    }

    const candidates = buildBitrateCandidates(detail);
    let qualities = [];

    if (candidates.length > 0) {
        qualities = candidates.map((c) => ({
            id: `${c.qNum}p-${c.isH265 ? "h265" : "h264"}`,
            label: c.isH265 ? `${c.qNum}p · H.265` : `${c.qNum}p`,
            resolution: c.resolution,
            quality: String(c.qNum),
            h265: c.isH265,
            approxSize: c.approxSize,
            downloadMode: obj.isAudioMuted ? "mute" : "auto",
        }));
    } else if (detail?.video?.playAddr) {
        const w = Number(detail.video?.width || 0);
        const h = Number(detail.video?.height || 0);
        const qNum = w > 0 && h > 0 ? normalizeTikTokQuality(null, w, h) : 720;
        qualities = [{
            id: `best-${qNum}`,
            label: w > 0 && h > 0 ? `${qNum}p` : "Best",
            resolution: w > 0 && h > 0 ? `${w}x${h}` : undefined,
            quality: String(qNum),
            downloadMode: obj.isAudioMuted ? "mute" : "auto",
        }];
    }

    if (qualities.length === 0) {
        return { error: "fetch.empty" };
    }

    return {
        service: "tiktok",
        title,
        author,
        duration,
        qualities,
    };
}

export default async function(obj) {
    const resolved = await resolveTikTokDetail(obj);
    if (resolved.error) {
        return { error: resolved.error };
    }

    const { postId, detail, cookie } = resolved;

    if (detail?.isContentClassified) {
        return { error: "content.post.age" };
    }

    if (!detail?.author) {
        return { error: "fetch.empty" };
    }

    let video, videoFilename, audioFilename, audio, images,
        filenameBase = `tiktok_${detail.author?.uniqueId || "user"}_${postId}`,
        bestAudio; // will get defaulted to m4a later on in match-action

    images = detail?.imagePost?.images;

    const playAddr = selectPlayAddr(detail, obj.quality, obj.h265);

    if (!obj.isAudioOnly && !images) {
        video = playAddr;
        videoFilename = `${filenameBase}.mp4`;
    } else {
        audio = playAddr;
        audioFilename = `${filenameBase}_audio`;

        if (obj.fullAudio || !audio) {
            audio = detail?.music?.playUrl;
            audioFilename += `_original`;
        }
        if (audio?.includes?.("mime_type=audio_mpeg")) bestAudio = "mp3";
    }

    if (video) {
        let subtitles, fileMetadata;
        if (obj.subtitleLang && detail?.video?.subtitleInfos?.length) {
            const langCode = convertLanguageCode(obj.subtitleLang);
            const subtitle = detail.video.subtitleInfos.find(
                (s) => s?.LanguageCodeName?.startsWith?.(langCode) && s?.Format === "webvtt"
            );
            if (subtitle?.Url) {
                subtitles = subtitle.Url;
                fileMetadata = {
                    sublanguage: langCode,
                };
            }
        }
        return {
            urls: video,
            subtitles,
            fileMetadata,
            filename: videoFilename,
            headers: { cookie },
        };
    }

    if (images && obj.isAudioOnly) {
        if (!audio) return { error: "fetch.empty" };
        return {
            urls: audio,
            audioFilename,
            isAudioOnly: true,
            bestAudio,
            headers: { cookie },
        };
    }

    if (images) {
        let imageLinks = images
            .map((i) => i?.imageURL?.urlList?.find?.((p) => p?.includes?.(".jpeg?")))
            .filter(Boolean)
            .map((url, i) => {
                if (obj.alwaysProxy) {
                    url = createStream({
                        service: "tiktok",
                        type: "proxy",
                        url,
                        filename: `${filenameBase}_photo_${i + 1}.jpg`,
                    });
                }

                return {
                    type: "photo",
                    url,
                };
            });

        if (imageLinks.length === 0) {
            return { error: "fetch.empty" };
        }

        return {
            picker: imageLinks,
            urls: audio,
            audioFilename,
            isAudioOnly: true,
            bestAudio,
            headers: { cookie },
        };
    }

    if (audio) {
        return {
            urls: audio,
            audioFilename,
            isAudioOnly: true,
            bestAudio,
            headers: { cookie },
        };
    }

    return { error: "fetch.empty" };
}
