<script lang="ts">
    import { createEventDispatcher } from "svelte"
    import { Main } from "../../../../types/IPC/Main"
    import { requestMain } from "../../../IPC/main"
    import { encodeFilePath } from "../../helpers/media"

    // all slides of a PowerPoint file as thumbnails, exported by PowerPoint (hidden, read-only) without a slideshow

    export let path: string
    // 1-based position of the live slide, 0 if none
    export let active = 0
    export let strip = false

    const dispatch = createEventDispatcher()

    let slides: string[] = []
    let ratio = 16 / 9
    let loading = true
    let failed = false

    let loadedPath = ""
    $: if (path && path !== loadedPath) load(path)
    function load(file: string) {
        loadedPath = file
        loading = true
        failed = false
        slides = []

        // exporting can take a while for big decks
        requestMain(Main.PPT_SLIDES, { path: file }, (data) => {
            if (loadedPath !== file) return
            loading = false
            if (!data?.slides?.length) {
                failed = true
                return
            }
            slides = data.slides
            ratio = data.ratio || 16 / 9
        }, 120000)
    }

    $: if (active && strip) scrollToActive(active)
    function scrollToActive(position: number) {
        setTimeout(() => document.querySelector(`.pptSlides.strip [data-slide="${position}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" }), 50)
    }
</script>

{#if loading}
    <p class="info">…</p>
{:else if !failed}
    <div class="pptSlides" class:strip>
        {#each slides as src, i}
            <button class="slide" class:active={active === i + 1} data-slide={i + 1} style="aspect-ratio: {ratio};" on:click={() => dispatch("select", i + 1)} title={String(i + 1)}>
                <img src={encodeFilePath(src)} alt="Slide {i + 1}" loading="lazy" draggable="false" />
                <span class="number">{i + 1}</span>
            </button>
        {/each}
    </div>
{/if}

<style>
    .info {
        padding: 10px;
        opacity: 0.6;
        text-align: center;
    }

    .pptSlides {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
        gap: 6px;
        padding: 6px;
        overflow: auto;
        align-content: start;
    }
    .pptSlides.strip {
        display: flex;
        overflow-x: auto;
        overflow-y: hidden;
    }
    .pptSlides.strip .slide {
        height: 70px;
        flex: none;
    }

    .slide {
        position: relative;
        padding: 0;
        border: 2px solid transparent;
        background: var(--primary-darkest);
        overflow: hidden;
        cursor: pointer;
    }
    .slide:hover,
    .slide.active {
        border-color: var(--secondary);
    }

    img {
        width: 100%;
        height: 100%;
        object-fit: contain;
        display: block;
    }

    .number {
        position: absolute;
        bottom: 2px;
        inset-inline-start: 2px;
        padding: 0 5px;
        font-size: 0.7em;
        background: rgb(0 0 0 / 0.6);
        color: white;
    }
</style>
