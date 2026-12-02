import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { json } from "@sveltejs/kit";
import { getCommit, getBranch, getRemote, getVersion } from "@imput/version-info";

async function readSiblingVersion(relPath: string, fallback: string) {
    try {
        const raw = await readFile(resolve(process.cwd(), relPath), "utf8");
        const parsed = JSON.parse(raw);
        if (typeof parsed?.version === "string" && parsed.version.trim()) {
            return parsed.version.trim();
        }
    } catch {}
    return fallback;
}

export async function GET() {
    const [commit, branch, remote, webVersion, upstreamVersion, desktopVersion] = await Promise.all([
        getCommit(),
        getBranch(),
        getRemote(),
        getVersion(),
        readSiblingVersion("../api/package.json", "11.7.1"),
        readSiblingVersion("../desktop/package.json", "1.0.0"),
    ]);

    return json({
        commit,
        branch,
        remote,
        version: webVersion,
        upstreamVersion,
        desktopVersion,
        upstreamRepo: "imputnet/cobalt",
    });
}

export const prerender = true;
