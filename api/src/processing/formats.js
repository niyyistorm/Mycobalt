import { strict as assert } from "node:assert";

import match from "./match.js";
import { env } from "../config.js";
import { testers } from "./service-patterns.js";
import { createResponse } from "./request.js";
import { friendlyServiceName } from "./service-alias.js";
import { extractYouTubeFormats } from "./services/youtube.js";
import { extractVimeoFormats } from "./services/vimeo.js";
import { extractTikTokFormats } from "./services/tiktok.js";
import { extractBilibiliFormats } from "./services/bilibili.js";
import { extractRedditFormats } from "./services/reddit.js";
import { extractSoundCloudFormats } from "./services/soundcloud.js";
import { extractVkFormats } from "./services/vk.js";

function mapServiceError(host, error) {
    let context;
    switch (error) {
        case "content.too_long":
            context = {
                limit: parseFloat((env.durationLimit / 60).toFixed(2)),
            };
            break;

        case "fetch.fail":
        case "fetch.rate":
        case "fetch.critical":
        case "link.unsupported":
        case "content.video.unavailable":
            context = {
                service: friendlyServiceName(host),
            };
            break;
    }

    return createResponse("error", {
        code: `error.api.${error}`,
        context,
    });
}

function cleanTitleFromFilename(filename, fallback) {
    if (!filename) return fallback;
    return filename.replace(/\.[^.]+$/, "").trim() || fallback;
}

export default async function listFormats({ host, patternMatch, params, authType }) {
    const { url } = params;
    assert(url instanceof URL);

    if (!testers[host]) {
        return createResponse("error", {
            code: "error.api.service.unsupported",
        });
    }

    if (!testers[host](patternMatch)) {
        return createResponse("error", {
            code: "error.api.link.unsupported",
            context: {
                service: friendlyServiceName(host),
            },
        });
    }

    const isAudioOnly = params.downloadMode === "audio";
    const isAudioMuted = params.downloadMode === "mute";
    const serviceName = friendlyServiceName(host);

    let freebind;
    let dispatcher;
    if (env.freebindCIDR) {
        freebind = await import("freebind");
        const requestIP = freebind.ip.random(env.freebindCIDR);
        dispatcher = freebind.dispatcherFromIP(requestIP, { strict: false });
    }

    try {
        if (host === "youtube") {
            const ytAudioOnly = url.hostname === "music.youtube.com" || isAudioOnly;
            const res = await extractYouTubeFormats({
                dispatcher,
                id: patternMatch.id.slice(0, 11),
                codec: ytAudioOnly ? "vp9" : params.youtubeVideoCodec,
                isAudioOnly: ytAudioOnly,
                isAudioMuted: ytAudioOnly ? false : isAudioMuted,
                dubLang: params.youtubeDubLang,
            });

            if (res?.error) {
                if (res.critical) {
                    return createResponse("critical", {
                        code: `error.api.${res.error}`,
                    });
                }
                return mapServiceError(host, res.error);
            }

            return {
                status: 200,
                body: {
                    status: "formats",
                    ...res,
                },
            };
        }

        if (host === "vimeo") {
            const res = await extractVimeoFormats({
                id: patternMatch.id.slice(0, 11),
                password: patternMatch.password,
                isAudioOnly,
                isAudioMuted,
            });

            if (res?.error) {
                return mapServiceError(host, res.error);
            }

            return {
                status: 200,
                body: {
                    status: "formats",
                    ...res,
                },
            };
        }

        if (host === "tiktok") {
            const res = await extractTikTokFormats({
                postId: patternMatch.postId,
                shortLink: patternMatch.shortLink,
                originalUrl: url.toString(),
                isAudioOnly,
                isAudioMuted,
                h265: params.allowH265,
            });

            if (res?.error) {
                return mapServiceError(host, res.error);
            }

            return {
                status: 200,
                body: {
                    status: "formats",
                    ...res,
                },
            };
        }

        if (host === "bilibili") {
            const res = await extractBilibiliFormats({
                ...patternMatch,
                isAudioOnly,
                isAudioMuted,
            });

            if (res?.error) {
                return mapServiceError(host, res.error);
            }

            return {
                status: 200,
                body: {
                    status: "formats",
                    ...res,
                },
            };
        }

        if (host === "reddit") {
            const res = await extractRedditFormats({
                ...patternMatch,
                dispatcher,
                isAudioOnly,
                isAudioMuted,
            });

            if (res?.error) {
                return mapServiceError(host, res.error);
            }

            return {
                status: 200,
                body: {
                    status: "formats",
                    ...res,
                },
            };
        }

        if (host === "soundcloud") {
            const res = await extractSoundCloudFormats({
                ...patternMatch,
            });

            if (res?.error) {
                return mapServiceError(host, res.error);
            }

            return {
                status: 200,
                body: {
                    status: "formats",
                    ...res,
                },
            };
        }

        if (host === "vk") {
            const res = await extractVkFormats({
                ownerId: patternMatch.ownerId,
                videoId: patternMatch.videoId,
                accessKey: patternMatch.accessKey,
                isAudioMuted,
            });

            if (res?.error) {
                return mapServiceError(host, res.error);
            }

            return {
                status: 200,
                body: {
                    status: "formats",
                    ...res,
                },
            };
        }

        // Fallback for all other supported services via standard match()
        const result = await match({ host, patternMatch, params, authType });
        if (result.status !== 200 || result.body?.status === "error") {
            return result;
        }

        const body = result.body;
        const rawFilename = body.output?.filename || body.filename || body.audioFilename;
        const title = body.output?.metadata?.title || cleanTitleFromFilename(rawFilename, `${serviceName} media`);
        const resolutionMatch = rawFilename?.match(/\b(\d{3,4}p(?:\d{2})?)\b/i)
            || rawFilename?.match(/(\d{3,4}x\d{3,4})/i);

        let qualities;
        if (isAudioOnly) {
            qualities = [{
                id: "audio",
                label: "Audio",
                quality: params.videoQuality || "1080",
                downloadMode: "audio",
            }];
        } else {
            const label = resolutionMatch ? resolutionMatch[1] : "Best";
            const qNum = label.match(/^(\d{3,4})p/i)?.[1] || params.videoQuality || "1080";
            qualities = [{
                id: `best-${qNum}`,
                label,
                quality: qNum,
                downloadMode: isAudioMuted ? "mute" : "auto",
            }];
        }

        return {
            status: 200,
            body: {
                status: "formats",
                service: serviceName,
                title,
                author: body.output?.metadata?.artist,
                qualities,
            },
        };
    } catch (err) {
        console.error(`[formats:${host}] unexpected error:`, err);
        return createResponse("error", {
            code: "error.api.fetch.critical",
            context: {
                service: serviceName,
            },
        });
    }
}
