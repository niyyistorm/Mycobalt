import { request } from "undici";
import { Readable } from "node:stream";
import { closeRequest, getHeaders, pipe } from "./shared.js";
import { handleHlsPlaylist, isHlsResponse, probeInternalHLSTunnel } from "./internal-hls.js";

const CHUNK_SIZE = BigInt(8e6); // 8 MB
const min = (a, b) => a < b ? a : b;

const serviceNeedsChunks = new Set(["youtube", "vk"]);

async function* readChunks(streamInfo, size) {
    let read = 0n, consecutiveTransplants = 0;
    while (read < size) {
        if (streamInfo.controller.signal.aborted) {
            throw new Error("controller aborted");
        }

        const chunk = await request(streamInfo.url, {
            headers: {
                ...getHeaders(streamInfo.service),
                Range: `bytes=${read}-${read + CHUNK_SIZE}`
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

        const expected = min(CHUNK_SIZE, size - read);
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
        while (attempts--) {
            req = await fetch(streamInfo.url, {
                headers: getHeaders(streamInfo.service),
                method: 'HEAD',
                dispatcher: streamInfo.dispatcher,
                signal
            });

            streamInfo.url = req.url;
            if (req.status === 403 && streamInfo.transplant) {
                try {
                    await streamInfo.transplant(streamInfo.dispatcher);
                } catch {
                    break;
                }
            } else break;
        }

        const rawLength = req.headers.get('content-length');
        const size = rawLength && /^\d+$/.test(rawLength) ? BigInt(rawLength) : 0n;

        if (req.status !== 200 || size <= 0n) {
            console.error(`[itunnel] upstream HEAD failed (${req.status}, size=${size}) for ${streamInfo.service}`);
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

        for (const headerName of ['content-type', 'content-length']) {
            const headerValue = req.headers.get(headerName);
            if (headerValue) res.setHeader(headerName, headerValue);
        }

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

        if (response.statusCode !== 200)
            throw "status is not 200 OK";

        const size = +response.headers['content-length'];
        if (isNaN(size))
            throw "content-length is not a number";

        return size;
    } catch {}
}
