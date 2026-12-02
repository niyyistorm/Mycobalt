import { request } from "undici";
import { Readable } from "node:stream";
import { closeRequest, getHeaders, pipe } from "./shared.js";
import { handleHlsPlaylist, isHlsResponse, probeInternalHLSTunnel } from "./internal-hls.js";

const CHUNK_SIZE = BigInt(8e6); // 8 MB
const min = (a, b) => a < b ? a : b;

const serviceNeedsChunks = new Set(["youtube", "vk", "bilibili"]);

function buildStreamHeaders(streamInfo) {
    const incoming = {};
    for (const [k, v] of (streamInfo.headers || [])) {
        const lower = String(k).toLowerCase();
        if (lower === 'host' || lower === 'connection' || lower === 'range' || lower === 'user-agent') {
            continue;
        }
        incoming[lower] = String(v);
    }
    return {
        ...incoming,
        ...getHeaders(streamInfo.service),
    };
}

function parseContentRangeTotal(headerVal) {
    const match = String(headerVal || "").match(/\/(\d+)\s*$/);
    return match ? BigInt(match[1]) : 0n;
}

async function* readChunks(streamInfo, size) {
    let read = 0n, consecutiveTransplants = 0;
    while (read < size) {
        if (streamInfo.controller.signal.aborted) {
            throw new Error("controller aborted");
        }

        const end = min(read + CHUNK_SIZE - 1n, size - 1n);
        const chunk = await request(streamInfo.url, {
            headers: {
                ...buildStreamHeaders(streamInfo),
                Range: `bytes=${read}-${end}`
            },
            dispatcher: streamInfo.dispatcher,
            signal: streamInfo.controller.signal,
            maxRedirections: 4
        });

        if (chunk.statusCode === 403 && consecutiveTransplants < 2 && streamInfo.transplant) {
            consecutiveTransplants++;
            await chunk.body.dump().catch(() => {});
            try {
                await streamInfo.transplant(streamInfo.dispatcher);
                continue;
            } catch {}
        }

        if (chunk.statusCode < 200 || chunk.statusCode >= 300) {
            await chunk.body.dump().catch(() => {});
            throw new Error(`upstream chunk failed with status ${chunk.statusCode}`);
        }

        consecutiveTransplants = 0;

        const expected = end - read + 1n;
        const rawLength = chunk.headers['content-length'];
        const headerSize = rawLength && /^\d+$/.test(String(rawLength)) ? BigInt(rawLength) : null;

        if (headerSize !== null && headerSize < expected / 2n) {
            closeRequest(streamInfo.controller);
        }

        let chunkBytes = 0n;
        for await (const data of chunk.body) {
            chunkBytes += BigInt(data.length);
            yield data;
        }

        if (chunkBytes === 0n) {
            throw new Error("upstream chunk returned 0 bytes");
        }

        read += chunkBytes;
    }
}

async function handleChunkedStream(streamInfo, res) {
    const { signal } = streamInfo.controller;
    const cleanup = (statusCode = 502) => {
        if (!res.headersSent) {
            res.status(statusCode);
        }
        res.end();
        closeRequest(streamInfo.controller);
    };

    try {
        let req, attempts = 3;
        let size = 0n;
        let contentType = null;

        while (attempts--) {
            const headers = buildStreamHeaders(streamInfo);
            req = await fetch(streamInfo.url, {
                headers,
                method: 'HEAD',
                dispatcher: streamInfo.dispatcher,
                signal
            });

            streamInfo.url = req.url;
            const rawLength = req.headers.get('content-length');
            size = req.status === 200 && rawLength && /^\d+$/.test(rawLength) ? BigInt(rawLength) : 0n;
            contentType = req.headers.get('content-type');

            // Some CDNs (e.g. Bilibili Akamai) reject HEAD with 403/567 but support bounded GET Range
            if (size <= 0n) {
                const probeRes = await fetch(streamInfo.url, {
                    headers: { ...headers, Range: 'bytes=0-0' },
                    dispatcher: streamInfo.dispatcher,
                    signal
                });
                const totalFromRange = parseContentRangeTotal(probeRes.headers.get('content-range'));
                try { await probeRes.body?.cancel(); } catch {}

                if ((probeRes.status === 206 || probeRes.status === 200) && totalFromRange > 0n) {
                    req = probeRes;
                    streamInfo.url = probeRes.url;
                    size = totalFromRange;
                    contentType = probeRes.headers.get('content-type') || contentType;
                    break;
                }
            }

            if (req.status === 403 && streamInfo.transplant) {
                try {
                    await streamInfo.transplant(streamInfo.dispatcher);
                } catch {
                    break;
                }
            } else break;
        }

        if ((req.status !== 200 && req.status !== 206) || size <= 0n) {
            console.error(`[itunnel] upstream HEAD/Range probe failed (${req.status}, size=${size}) for ${streamInfo.service}`);
            return cleanup(req.status >= 400 ? 502 : 500);
        }

        const generator = readChunks(streamInfo, size);

        const abortGenerator = () => {
            generator.return();
            signal.removeEventListener('abort', abortGenerator);
        }

        signal.addEventListener('abort', abortGenerator);

        const stream = Readable.from(generator);
        stream.on('error', (err) => {
            if (!signal.aborted && err?.name !== 'AbortError') {
                console.error(`[itunnel] chunk stream error for ${streamInfo.service}:`, err?.message || err);
            }
        });

        if (contentType) res.setHeader('content-type', contentType);
        res.setHeader('content-length', size.toString());

        pipe(stream, res, () => cleanup(502));
    } catch (err) {
        if (!signal.aborted && err?.name !== 'AbortError') {
            console.error(`[itunnel] chunked handler failed for ${streamInfo.service}:`, err?.message || err);
        }
        cleanup(502);
    }
}

async function handleGenericStream(streamInfo, res) {
    const { signal } = streamInfo.controller;
    const cleanup = (statusCode = 502) => {
        if (!res.headersSent) {
            res.status(statusCode);
        }
        res.end();
    };

    try {
        const mergedHeaders = {
            ...getHeaders(streamInfo.service),
            ...Object.fromEntries(streamInfo.headers || []),
            host: undefined,
            connection: undefined,
        };

        const fileResponse = await request(streamInfo.url, {
            headers: mergedHeaders,
            dispatcher: streamInfo.dispatcher,
            signal,
            maxRedirections: 16
        });

        res.status(fileResponse.statusCode);
        fileResponse.body.on('error', () => {});

        const isHls = isHlsResponse(fileResponse, streamInfo);

        for (const [ name, value ] of Object.entries(fileResponse.headers)) {
            if (!isHls || name.toLowerCase() !== 'content-length') {
                res.setHeader(name, value);
            }
        }

        if (fileResponse.statusCode < 200 || fileResponse.statusCode > 299) {
            console.error(`[itunnel] upstream generic status ${fileResponse.statusCode} for ${streamInfo.service}`);
            await fileResponse.body.dump().catch(() => {});
            return cleanup(fileResponse.statusCode);
        }

        if (isHls) {
            await handleHlsPlaylist(streamInfo, fileResponse, res);
        } else {
            pipe(fileResponse.body, res, () => cleanup(502));
        }
    } catch (err) {
        console.error(`[itunnel] generic handler failed for ${streamInfo.service}:`, err?.message || err);
        closeRequest(streamInfo.controller);
        cleanup(502);
    }
}

export function internalStream(streamInfo, res) {
    if (streamInfo.headers) {
        streamInfo.headers.delete('icy-metadata');
    }

    if (serviceNeedsChunks.has(streamInfo.service) && !streamInfo.isHLS) {
        return handleChunkedStream(streamInfo, res);
    }

    return handleGenericStream(streamInfo, res);
}

export async function probeInternalTunnel(streamInfo) {
    try {
        const signal = AbortSignal.timeout(3000);
        const headers = {
            ...Object.fromEntries(streamInfo.headers || []),
            ...getHeaders(streamInfo.service),
            host: undefined,
            range: undefined
        };

        if (streamInfo.isHLS) {
            return probeInternalHLSTunnel({
                ...streamInfo,
                signal,
                headers
            });
        }

        const response = await request(streamInfo.url, {
            method: 'HEAD',
            headers,
            dispatcher: streamInfo.dispatcher,
            signal,
            maxRedirections: 16
        });

        if (response.statusCode === 200) {
            const size = +response.headers['content-length'];
            if (!isNaN(size) && size > 0) {
                return size;
            }
        }

        const rangeResponse = await request(streamInfo.url, {
            method: 'GET',
            headers: { ...headers, range: 'bytes=0-0' },
            dispatcher: streamInfo.dispatcher,
            signal,
            maxRedirections: 16
        });
        await rangeResponse.body.dump().catch(() => {});

        const total = Number(parseContentRangeTotal(rangeResponse.headers['content-range']));
        if (total > 0) {
            return total;
        }
    } catch {}
}
