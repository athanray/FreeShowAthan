<script lang="ts">
    import { onMount } from "svelte"
    import { Main } from "../../../../types/IPC/Main"
    import type { ShowRef } from "../../../../types/Projects"
    import { requestMain, sendMain } from "../../../IPC/main"
    import { os, outLocked, outputs, presentationApps, presentationData, special, startPresentation } from "../../../stores"
    import { translateText } from "../../../utils/language"
    import Icon from "../../helpers/Icon.svelte"
    import { getFileName, removeExtension } from "../../helpers/media"
    import { getActiveOutputs, getOutputContent, setOutput } from "../../helpers/output"
    import T from "../../helpers/T.svelte"
    import Button from "../../inputs/Button.svelte"
    import Dropdown from "../../inputs/Dropdown.svelte"
    import MaterialCheckbox from "../../inputs/MaterialCheckbox.svelte"
    import { clearBackground, clearSlide } from "../../output/clear"
    import Center from "../../system/Center.svelte"
    import PowerPointSlides from "./PowerPointSlides.svelte"
    import ScreenCapture from "./ScreenCapture.svelte"

    export let show: ShowRef

    // WIP use savedScreen = $projects[$activeProject || ""].shows.find((a) => a.id === path)?.data?.screenName to determine if it is active or not

    onMount(() => {
        requestMain(Main.SLIDESHOW_GET_APPS, undefined, (a) => presentationApps.set(a || []))
    })

    // Presenter View is only supported when controlling PowerPoint on Windows
    $: canUsePresenterView = $os.platform === "win32" && ($special.presentationApp || "PowerPoint") === "PowerPoint"

    // slide to jump to once the slideshow is live (thumbnail clicked before starting)
    let pendingSlide = 0
    function selectSlide(index: number) {
        if ($outLocked) return

        if (outSlide?.id === show.id) {
            sendMain(Main.PRESENTATION_CONTROL, { action: "goto", index })
            return
        }

        if (opening) return
        pendingSlide = index
        newPresentation()
    }

    let opening = false
    let retry = false
    function newPresentation() {
        if ($outLocked) return

        reset()
        opening = true

        sendMain(Main.START_SLIDESHOW, { path: show.id, program: $special.presentationApp || "PowerPoint", presenterView: canUsePresenterView && !!$special.presentationPresenterView })
        clearSlide()

        setTimeout(() => (opening ? (retry = true) : ""), 8000)
    }

    // start automatically when the item is played (double click in the project)
    $: if ($startPresentation === show.id && $presentationApps?.length) autoStart()
    function autoStart() {
        startPresentation.set(null)
        if (opening || $outLocked || outSlide?.id === show.id) return
        newPresentation()
    }

    function keydown(e: KeyboardEvent) {
        if ($outLocked || !$presentationApps?.length) return

        if (e.key === " ") {
            e.preventDefault()
            if (outSlide?.id === show.id) sendMain(Main.PRESENTATION_CONTROL, { action: "next" })
            else if (!opening) newPresentation()
        }
    }

    $: outSlide = getOutputContent("", $outputs)

    $: if (opening && $presentationData?.id === show.id) start()
    function start() {
        let name = show.name || removeExtension(getFileName(show.id))
        setOutput("slide", { type: "ppt", id: show.id, name, page: $presentationData.stat?.position - 1, pages: $presentationData.stat?.slides })

        // update current out slide manually
        let outputId = getActiveOutputs($outputs, false, true, true)[0]
        outSlide = $outputs[outputId]?.out?.slide

        clearBackground()
        reset()

        if (pendingSlide > 1) {
            const index = pendingSlide
            setTimeout(() => sendMain(Main.PRESENTATION_CONTROL, { action: "goto", index }), 300)
        }
        pendingSlide = 0
    }

    // the slideshow is no longer stopped when just selecting another item (it could be live), it is stopped when other content is played or cleared (see setOutput)

    $: if (show.id) reset()
    function reset() {
        opening = false
        retry = false
    }

    function restartPresentation() {
        presentationData.set({})
        newPresentation()
    }
</script>

<svelte:window on:keydown={keydown} />

{#if $presentationApps === null}
    <Center faded><T id="remote.loading" /></Center>
{:else if !$presentationApps.length}
    <Center>
        <T id="presentation_control.unsupported" />
        {$os.platform || "this OS"}.
        <br />
        <T id="presentation_control.unsupported_tip" />
    </Center>
{:else if outSlide?.id === show.id}
  <div class="live">
    <div class="fill grow">
        <ScreenCapture path={show.id} />
    </div>

    {#if $presentationData?.id === show.id && $presentationData?.stat?.slides}
        <div class="info">
            <Button on:click={restartPresentation} title={translateText("presentation_control.restart")}>
                <Icon id="refresh" />
            </Button>
            <p style="white-space: normal;overflow: auto;padding: 3px 8px;">
                <b>{$presentationData.info?.titles?.[$presentationData.stat?.position - 1] || ""}</b>
                <span style="padding-inline-start: 10px;">{$presentationData.info?.notes[$presentationData.stat?.position - 1] || ""}</span>
            </p>
        </div>
    {/if}

    <PowerPointSlides path={show.id} active={$presentationData?.id === show.id ? $presentationData?.stat?.position || 0 : 0} strip on:select={(e) => selectSlide(e.detail)} />
  </div>
{:else if opening}
    <Center>
        <p><T id="presentation_control.opening" /></p>
        {#if retry}
            <br />
            <T id="presentation_control.retry" />
            <Button on:click={newPresentation} style="margin-top: 8px;"><T id="presentation_control.try_again" /></Button>
        {/if}
    </Center>
{:else}
    <div style="display: flex;flex-direction: column;height: 100%;">
        <Dropdown
            options={$presentationApps.map((id) => ({ name: id }))}
            value={$special.presentationApp || "PowerPoint"}
            on:click={(e) => {
                special.update((a) => {
                    a.presentationApp = e.detail?.name
                    return a
                })
            }}
        />

        {#if canUsePresenterView}
            <MaterialCheckbox
                label="presentation_control.presenter_view"
                title="presentation_control.presenter_view_tip"
                checked={!!$special.presentationPresenterView}
                on:change={(e) => {
                    special.update((a) => {
                        a.presentationPresenterView = e.detail
                        return a
                    })
                }}
            />
        {/if}

        <div class="slides-area">
            <PowerPointSlides path={show.id} on:select={(e) => selectSlide(e.detail)} />
        </div>

        <div class="start">
            <Button on:click={newPresentation} style="font-size: 1.6em;width: 100%;" center>
                <Icon id="play" size={2} right />
                <T id="presentation_control.start" />
            </Button>
        </div>
    </div>
{/if}

<style>
    .fill {
        position: relative;
        height: 100%;

        display: flex;
        /* align-items: center; */
    }

    .live {
        display: flex;
        flex-direction: column;
        height: 100%;
    }
    .fill.grow {
        height: auto;
        flex: 1;
        min-height: 0;
    }

    .slides-area {
        flex: 1;
        min-height: 0;
        overflow: auto;
    }
    .start {
        flex: none;
    }

    .info {
        width: 100%;
        max-height: 60%;
        background-color: var(--primary-darkest);

        display: flex;
    }
</style>
