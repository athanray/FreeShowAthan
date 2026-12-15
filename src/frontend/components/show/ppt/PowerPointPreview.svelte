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
    import ScreenCapture from "./ScreenCapture.svelte"

    export let show: ShowRef

    // WIP use savedScreen = $projects[$activeProject || ""].shows.find((a) => a.id === path)?.data?.screenName to determine if it is active or not

    onMount(() => {
        requestMain(Main.SLIDESHOW_GET_APPS, undefined, (a) => presentationApps.set(a || []))
        requestMain(Main.PPT_NATIVE_AVAILABLE, undefined, (available) => (nativeAvailable = !!available))
    })

    // Presenter View is only supported when controlling PowerPoint on Windows
    $: canUsePresenterView = $os.platform === "win32" && ($special.presentationApp || "PowerPoint") === "PowerPoint"

    // optional native mode (hidden PowerPoint over COM). Default stays the Controller (window capture) mode
    let nativeAvailable = false
    $: nativeMode = $special.presentationMode === "native" && nativeAvailable && ($special.presentationApp || "PowerPoint") === "PowerPoint"

    let opening = false
    let retry = false
    function newPresentation() {
        if ($outLocked) return

        reset()
        opening = true

        sendMain(Main.START_SLIDESHOW, {
            path: show.id,
            program: $special.presentationApp || "PowerPoint",
            presenterView: canUsePresenterView && !!$special.presentationPresenterView,
            native: nativeMode
        })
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
    <div class="fill">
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

        {#if nativeAvailable}
            <Dropdown
                options={[{ name: "Controller (default)" }, { name: "Native (experimental)" }]}
                value={$special.presentationMode === "native" ? "Native (experimental)" : "Controller (default)"}
                on:click={(e) => {
                    special.update((a) => {
                        a.presentationMode = e.detail?.name === "Native (experimental)" ? "native" : "capture"
                        return a
                    })
                }}
            />
        {/if}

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

        <div class="fill">
            <Button on:click={newPresentation} style="font-size: 4em;width: 100%;" center>
                <Icon id="play" size={6} right />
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

    .info {
        width: 100%;
        max-height: 60%;
        background-color: var(--primary-darkest);

        display: flex;
    }
</style>
