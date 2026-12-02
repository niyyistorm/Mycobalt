<script lang="ts">
    import "@fontsource/redaction-10/400.css";

    import { t } from "$lib/i18n/translations";

    import DonateBanner from "$components/donate/DonateBanner.svelte";
    import DonateCardContainer from "$components/donate/DonateCardContainer.svelte";

    import IconBrandGithub from "@tabler/icons-svelte/IconBrandGithub.svelte";
    import IconCode from "@tabler/icons-svelte/IconCode.svelte";
    import IconExternalLink from "@tabler/icons-svelte/IconExternalLink.svelte";
</script>

<svelte:head>
    <title>
        {$t("tabs.donate")} ~ {$t("general.cobalt")}
    </title>
    <meta
        property="og:title"
        content="{$t("tabs.donate")} ~ {$t("general.cobalt")}"
    />
</svelte:head>

<div id="donate-page-wrapper">
    <main id="donate-page">
        <DonateBanner />

        <section id="support-options">
            <DonateCardContainer id="upstream-card" classes="fork-card">
                <div class="fork-card-header">
                    <div class="donate-card-title">
                        <IconBrandGithub />
                        <span>{$t("donate.card.upstream.title")}</span>
                    </div>
                    <div class="donate-card-subtitle">
                        {$t("donate.card.upstream.subtitle")}
                    </div>
                </div>
                <p class="fork-card-desc">
                    {$t("donate.card.upstream.desc")}
                </p>
                <a
                    class="upstream-repo-link"
                    href="https://github.com/imputnet/cobalt"
                    target="_blank"
                    rel="noopener noreferrer"
                >
                    <span>{$t("donate.card.upstream.button")}</span>
                    <IconExternalLink />
                </a>
            </DonateCardContainer>

            <DonateCardContainer id="desktop-card" classes="fork-card">
                <div class="fork-card-header">
                    <div class="donate-card-title">
                        <IconCode />
                        <span>{$t("donate.card.desktop.title")}</span>
                    </div>
                    <div class="donate-card-subtitle">
                        {$t("donate.card.desktop.subtitle")}
                    </div>
                </div>
                <ul class="fork-feature-list">
                    <li>{$t("donate.card.desktop.item_backend")}</li>
                    <li>{$t("donate.card.desktop.item_formats")}</li>
                    <li>{$t("donate.card.desktop.item_history")}</li>
                </ul>
            </DonateCardContainer>
        </section>

        <section id="motivation" class="long-text">
            <p>{$t("donate.body.overview")}</p>
            <p>{$t("donate.body.purpose")}</p>
            <p>{$t("donate.body.credits")}</p>
        </section>
    </main>
</div>

<style>
    #donate-page-wrapper {
        display: flex;
        width: 100%;
        height: max-content;
        justify-content: center;
        overflow-y: scroll;
        overflow-x: hidden;
        padding: var(--padding);
    }

    #donate-page {
        --donate-border-radius: 24px;
        --donate-border-opacity: 0.1;
        --donate-gradient-start: #1a1a1a;
        --donate-gradient-end: #404040;

        max-width: 100%;
        width: 900px;

        display: flex;
        flex-direction: column;
        gap: 15px;
    }

    :global([data-theme="dark"]) #donate-page {
        --donate-border-opacity: 0.05;
        --donate-gradient-start: #111111;
        --donate-gradient-end: #2a2a2a;
    }

    #support-options {
        display: flex;
        flex-direction: row;
        gap: 15px;
        width: 100%;
    }

    :global(.fork-card) {
        padding: var(--donate-card-main-padding);
        justify-content: space-between;
        gap: 12px;
        min-height: 170px;
    }

    .fork-card-header {
        display: flex;
        flex-direction: column;
        gap: 2px;
    }

    .fork-card-header :global(svg) {
        width: 19px;
        height: 19px;
        stroke-width: 1.8px;
    }

    .fork-card-desc {
        margin: 0;
        font-size: 13.5px;
        line-height: 1.55;
        color: rgba(255, 255, 255, 0.85);
    }

    .upstream-repo-link {
        display: inline-flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        border-radius: var(--donate-card-padding);
        background: rgba(255, 255, 255, 0.08);
        padding: 11px 14px;
        color: var(--white);
        text-decoration: none;
        font-size: 13.5px;
        font-weight: 500;
        transition: background 0.15s ease;
    }

    .upstream-repo-link:hover {
        background: rgba(255, 255, 255, 0.15);
    }

    .upstream-repo-link :global(svg) {
        width: 16px;
        height: 16px;
        opacity: 0.8;
    }

    .fork-feature-list {
        margin: 0;
        padding-left: 18px;
        display: flex;
        flex-direction: column;
        gap: 6px;
        font-size: 13px;
        line-height: 1.45;
        color: rgba(255, 255, 255, 0.85);
    }

    #motivation {
        padding: 0 12px 12px;
    }

    #motivation p:first-child {
        margin-block-start: 10px;
    }

    @media screen and (max-width: 760px) {
        #support-options {
            flex-direction: column;
        }

        #motivation {
            padding: 0 6px 12px;
        }
    }
</style>
