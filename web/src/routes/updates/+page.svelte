<script lang="ts">
    import { onMount } from "svelte";
    import { page } from "$app/stores";
    import { browser } from "$app/environment";

    import { version } from "$lib/version";
    import cachedInfo from "$lib/state/server-info";
    import { getDesktopBridge } from "$lib/download";
    import { t } from "$lib/i18n/translations";
    import { getAllChangelogs } from "$lib/changelogs";
    import type { Optional } from "$lib/types/generic";
    import type { ChangelogImport } from "$lib/types/changelogs";

    import ChangelogEntry from "$components/changelog/ChangelogEntry.svelte";

    import IconArrowLeft from "@tabler/icons-svelte/IconArrowLeft.svelte";
    import IconArrowRight from "@tabler/icons-svelte/IconArrowRight.svelte";
    import IconGitFork from "@tabler/icons-svelte/IconGitFork.svelte";
    import IconExternalLink from "@tabler/icons-svelte/IconExternalLink.svelte";

    const changelogs = getAllChangelogs();
    const versions = Object.keys(changelogs);

    let desktopAppVersion = "";

    onMount(async () => {
        const info = await getDesktopBridge()?.getAppInfo?.().catch(() => null);
        if (info?.appVersion) {
            desktopAppVersion = info.appVersion;
        }
    });

    $: resolvedDesktopVersion = desktopAppVersion || $version?.desktopVersion || "1.0.0";
    $: resolvedUpstreamVersion =
        $cachedInfo?.info?.cobalt?.version || $version?.upstreamVersion || "11.7.1";
    $: resolvedCommit = $version?.commit ? $version.commit.slice(0, 8) : "a636575b";

    let changelog: Optional<{
        version: string;
        page: Promise<ChangelogImport>;
    }>;
    let currentIndex = 0;
    let wrapper: HTMLDivElement;

    {
        const hash = $page.url.hash.replace("#", "");
        const versionIndex = versions.indexOf(hash);
        if (versionIndex !== -1 && currentIndex !== versionIndex) {
            currentIndex = versionIndex;
        }
    }

    const loadChangelog = async () => {
        const version = versions[currentIndex];
        changelog = {
            version,
            page: changelogs[version]() as Promise<ChangelogImport>,
        };

        if (browser) {
            window.location.hash = version;
        }

        await changelog.page;
    };

    const loadNext = () => {
        if (currentIndex < versions.length - 1) ++currentIndex;
    };

    const loadPrev = () => {
        if (currentIndex > 0) --currentIndex;
    };

    const preloadNext = () => {
        if (!next) return;
        changelogs[next]().catch(() => {});
    };

    const handleKeydown = (e: KeyboardEvent) => {
        if (e.key === "ArrowLeft") loadPrev();
        else if (e.key === "ArrowRight") loadNext();
    };

    const handleScroll = (e: WheelEvent) => {
        if (!(e.target instanceof HTMLElement)) {
            return;
        }

        if (!wrapper.contains(e.target)) {
            wrapper.scrollTop += e.deltaY;
            e.preventDefault();
        }
    };

    $: prev = versions[currentIndex - 1];
    $: next = versions[currentIndex + 1];
    $: currentIndex, loadChangelog();
</script>

<svelte:head>
    <title>
        {$t("tabs.updates")} ~ {$t("general.cobalt")}
    </title>
    <meta
        property="og:title"
        content="{$t("tabs.updates")} ~ {$t("general.cobalt")}"
    />
</svelte:head>

<svelte:window on:keydown={handleKeydown} />

<div class="news" tabindex="-1" on:wheel={handleScroll}>
    {#if changelog}
        <div id="left-button" class="button-wrapper-desktop">
            {#if prev}
                <button
                    on:click={loadPrev}
                    aria-label={$t("updates.button.previous", { value: prev })}
                >
                    <IconArrowLeft />
                    {prev || ""}
                </button>
            {/if}
        </div>
        <div class="changelog-wrapper" bind:this={wrapper}>
            <section id="desktop-fork-updates" aria-label={$t("updates.fork.heading")}>
                <div class="fork-updates-header">
                    <div class="fork-updates-title-row">
                        <IconGitFork />
                        <h1 class="fork-updates-title">{$t("updates.fork.heading")}</h1>
                    </div>
                    <a
                        class="fork-upstream-link"
                        href="https://github.com/imputnet/cobalt"
                        target="_blank"
                        rel="noopener noreferrer"
                    >
                        <span>{$t("updates.fork.repo_link")}</span>
                        <IconExternalLink />
                    </a>
                </div>

                <div class="fork-version-grid">
                    <div class="fork-version-card">
                        <div class="fork-version-label">{$t("updates.fork.desktop_label")}</div>
                        <div class="fork-version-value">v{resolvedDesktopVersion}</div>
                    </div>
                    <div class="fork-version-card">
                        <div class="fork-version-label">{$t("updates.fork.upstream_label")}</div>
                        <div class="fork-version-value">v{resolvedUpstreamVersion}</div>
                    </div>
                    <div class="fork-version-card">
                        <div class="fork-version-label">{$t("updates.fork.commit_label")}</div>
                        <div class="fork-version-value mono">{resolvedCommit}</div>
                    </div>
                </div>

                <div class="fork-update-status subtext">
                    <strong>{$t("updates.fork.status_label")}:</strong>
                    <span>{$t("updates.fork.status_value")}</span>
                </div>

                <div class="fork-changes-box">
                    <h2 class="fork-changes-title">{$t("updates.fork.changes_title")}</h2>
                    <ul class="fork-changes-list">
                        <li>{$t("updates.fork.change_backend")}</li>
                        <li>{$t("updates.fork.change_formats")}</li>
                        <li>{$t("updates.fork.change_tiktok")}</li>
                        <li>{$t("updates.fork.change_history")}</li>
                        <li>{$t("updates.fork.change_ui")}</li>
                    </ul>
                </div>
            </section>

            <div class="upstream-archive-divider subtext">
                {$t("updates.fork.upstream_history_heading")}
            </div>

            {#await changelog.page}
                {#key changelog.version}
                    <ChangelogEntry
                        version={changelog.version}
                        skeleton
                    />
                {/key}
            {:then page}
                <svelte:component
                    this={page.default}
                    {...page.metadata}
                    version={changelog.version}
                />
            {/await}

            <div class="button-wrapper-mobile" class:only-right={!prev}>
                {#if prev}
                    <button
                        on:click={loadPrev}
                        aria-label={$t("updates.button.previous", { value: prev })}
                    >
                        <IconArrowLeft />
                        {prev || ""}
                    </button>
                {/if}
                {#if next}
                    <button
                        on:click={loadNext}
                        on:focus={preloadNext}
                        on:mousemove={preloadNext}
                        aria-label={$t("updates.button.next", { value: next })}
                    >
                        {next || ""}
                        <IconArrowRight />
                    </button>
                {/if}
            </div>
        </div>
        <div id="right-button" class="button-wrapper-desktop">
            {#if next}
                <button
                    on:click={loadNext}
                    on:focus={preloadNext}
                    on:mousemove={preloadNext}
                    aria-label={$t("updates.button.next", { value: next })}
                >
                    {next || ""}
                    <IconArrowRight />
                </button>
            {/if}
        </div>
    {/if}
</div>

<style>
    .news {
        display: flex;
        width: 100%;
        flex-direction: row;
        justify-content: space-evenly;
    }

    .button-wrapper-desktop {
        display: flex;
        justify-content: center;
        align-items: center;
        height: 100%;
    }

    .button-wrapper-desktop button {
        position: absolute;
        background-color: transparent;
        display: flex;
        border: none;
    }

    button :global(svg) {
        stroke-width: 1.6px;
    }

    .button-wrapper-desktop button {
        box-shadow: none;
    }

    .changelog-wrapper {
        flex: 1;
        max-width: 850px;
        overflow-x: hidden;
        padding: var(--padding);
        padding-top: calc(var(--padding) + 1em);
    }

    .button-wrapper-mobile {
        display: none;
    }

    @media only screen and (max-width: 1150px) {
        .button-wrapper-mobile {
            display: flex;
            padding: var(--border-radius);
            padding-top: 0;
            justify-content: space-between;
        }

        .button-wrapper-mobile.only-right {
            justify-content: end;
        }

        .button-wrapper-desktop {
            display: none;
        }
    }

    @media screen and (max-width: 535px) {
        .changelog-wrapper {
            padding-top: var(--padding);
        }
    }

    #desktop-fork-updates {
        display: flex;
        flex-direction: column;
        gap: 12px;
        padding: 16px;
        border-radius: 16px;
        background: var(--button);
        box-shadow: var(--button-box-shadow);
        margin-bottom: 18px;
    }

    .fork-updates-header {
        display: flex;
        flex-direction: row;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
    }

    .fork-updates-title-row {
        display: flex;
        flex-direction: row;
        align-items: center;
        gap: 8px;
        color: var(--secondary);
    }

    .fork-updates-title-row :global(svg) {
        width: 22px;
        height: 22px;
        stroke-width: 1.8px;
    }

    .fork-updates-title {
        margin: 0;
        font-size: 18px;
        font-weight: 600;
    }

    .fork-upstream-link {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 6px 10px;
        border-radius: 8px;
        background: var(--button-elevated);
        color: var(--secondary);
        text-decoration: none;
        font-size: 12.5px;
        font-weight: 500;
    }

    .fork-upstream-link:hover {
        background: var(--button-elevated-hover);
    }

    .fork-upstream-link :global(svg) {
        width: 14px;
        height: 14px;
    }

    .fork-version-grid {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 10px;
    }

    .fork-version-card {
        display: flex;
        flex-direction: column;
        gap: 3px;
        padding: 10px 12px;
        border-radius: 11px;
        background: var(--button-elevated);
    }

    .fork-version-label {
        font-size: 11px;
        color: var(--gray);
        text-transform: lowercase;
    }

    .fork-version-value {
        font-size: 15px;
        font-weight: 600;
        color: var(--secondary);
    }

    .fork-version-value.mono {
        font-family: "IBM Plex Mono", monospace;
    }

    .fork-update-status {
        display: flex;
        flex-direction: row;
        flex-wrap: wrap;
        gap: 5px;
        padding: 0;
        font-size: 12.5px;
    }

    .fork-changes-box {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding-top: 2px;
    }

    .fork-changes-title {
        margin: 0;
        font-size: 13.5px;
        font-weight: 600;
        color: var(--secondary);
    }

    .fork-changes-list {
        margin: 0;
        padding-left: 18px;
        display: flex;
        flex-direction: column;
        gap: 4px;
        font-size: 12.5px;
        line-height: 1.5;
        color: var(--gray);
    }

    .upstream-archive-divider {
        padding: 0 2px 10px;
        font-size: 12px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        border-bottom: 1px solid var(--button-stroke);
        margin-bottom: 14px;
    }

    @media screen and (max-width: 640px) {
        .fork-version-grid {
            grid-template-columns: 1fr;
        }
    }
</style>
