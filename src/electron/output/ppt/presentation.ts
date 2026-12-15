import { desktopCapturer } from "electron"
import os from "os"
import Slideshow from "slideshow"
import { getMainWindow, isProd } from "../.."
import { ToMain } from "../../../types/IPC/ToMain"
import { sendToMain } from "../../IPC/main"
import { getConnections, toServer } from "../../servers"
import { OutputHelper } from "../OutputHelper"
import { OutputValues } from "../helpers/OutputValues"

// from "slideshow" - "connector.js"
const connectors = {
    darwin: ["Keynote", "Keynote 5", "Keynote 6", "PowerPoint"], // , "PowerPoint 2011", "PowerPoint 2016"
    win32: ["PowerPoint"] // , "PowerPoint 2010", "PowerPoint 2013"
}

export function getPresentationApplications() {
    const list: string[] = (connectors as any)[os.platform()] || []
    return list
}

let alwaysOnTopDisabled: string[] = []
let starting = false
export async function startSlideshow(data: { path: string; program: string; presenterView?: boolean }) {
    if (closing || starting) return
    starting = true

    await initPresentation(data.path, data.program.toLowerCase().replaceAll(" ", ""), !!data.presenterView)

    if (alwaysOnTopDisabled.length) return
    OutputHelper.getAllOutputs().forEach((output) => {
        if (output.window.isAlwaysOnTop()) {
            OutputValues.updateValue({ id: output.id, key: "alwaysOnTop", value: false })
            alwaysOnTopDisabled.push(output.id)
        }
    })
}

let closing = false
function stopSlideshow() {
    if (!currentSlideshow || closing || starting) return
    closing = true
    if (stateUpdater) clearTimeout(stateUpdater)

    currentSlideshow
        .stop()
        // closing does not work, so leave it open to remove confusion
        // .then(() => currentSlideshow!.close())
        // .then(() => currentSlideshow!.quit())
        .then(end)
        .catch((err) => {
            if (err !== "still no running slideshow" && err !== "still no active presentation") {
                console.error("Error when closing:", err)
            }
            end()
        })
    // .done()

    function end() {
        try {
            currentSlideshow!.end()
        } catch (err) {
            console.error("Error when ending:", err)
        }

        const stoppedPresentation = openedPresentation
        currentSlideshow = null
        closing = false
        openedPresentation = ""
        sawViewing = false

        // tell the app the slideshow is over (clears the output if it still shows the PowerPoint window) and go back to FreeShow
        if (stoppedPresentation) {
            sendToMain(ToMain.PRESENTATION_STATE, { id: stoppedPresentation, stat: {}, info: {}, ended: true })
            endRemote()
        }
        getMainWindow()?.focus()

        setTimeout(() => {
            alwaysOnTopDisabled.forEach((id) => {
                OutputValues.updateValue({ id, key: "alwaysOnTop", value: true })
            })
            alwaysOnTopDisabled = []
        })
    }
}

let currentSlideshow: Slideshow | null = null
let openedPresentation = ""
async function initPresentation(path: string, program = "powerpoint", presenterView = false) {
    if (currentSlideshow) {
        try {
            await currentSlideshow.stop()
            // closing does not work, so leave it open to remove confusion
            // if (openedPresentation !== path) {
            //     await currentSlideshow.close()
            // }
            // await currentSlideshow.quit()
        } catch (err) {
            if (err !== "still no running slideshow" && err !== "still no active presentation") {
                console.error("CLOSE", err)
            }
        }
    }

    try {
        currentSlideshow = new Slideshow(program, isProd)

        // Fix encoding to allow non-English characters.
        ;(currentSlideshow as any).connector.c.stdin.setEncoding("latin1")
        ;(currentSlideshow as any).connector.c.stdout.setEncoding("latin1")
    } catch (err) {
        if ((err as Error).message.includes("unsupported platform")) {
            sendToMain(ToMain.ALERT, "Presentation app could not start, try opening it manually!")
        } else {
            console.error("INIT", err)
            sendToMain(ToMain.ALERT, String(err))
        }

        starting = false
        return
    }

    try {
        await currentSlideshow.boot(path)
    } catch (err) {
        console.error("BOOT", err)
        if (err === "application still not running") {
            sendToMain(ToMain.ALERT, "Presentation app could not start, try opening it manually!")
        } else {
            sendToMain(ToMain.ALERT, String(err))
        }

        if (typeof err === "string" && (err.includes("Connector process") || err.includes("not running") || err.includes("ended unexpectedly"))) {
            currentSlideshow = null
            starting = false
            return
        }
    }

    if (openedPresentation !== path) {
        try {
            await currentSlideshow.open(path)
        } catch (err) {
            console.error("OPEN", err)
            if (err === "Something went wrong with the presentation controller") {
                sendToMain(ToMain.ALERT, "Presentation app could not start, try opening it manually!")
            } else {
                sendToMain(ToMain.ALERT, String(err))
            }

            if (typeof err === "string" && (err.includes("Connector process") || err.includes("not running") || err.includes("ended unexpectedly"))) {
                currentSlideshow = null
                starting = false
                return
            }
        }
    }

    openedPresentation = path
    sawViewing = false

    try {
        // presenter view is only supported by the PowerPoint connector on Windows (patched by scripts/patchSlideshow.js)
        await currentSlideshow.start(presenterView)
    } catch (err) {
        console.error("START", err)
        if (err === "still no active presentation") {
            sendToMain(ToMain.ALERT, "Could not start presentation, please open it manually and try again!")
        } else {
            sendToMain(ToMain.ALERT, String(err))
        }

        starting = false
        return
    }

    // focus on main window instead of PowerPoint window (seemingly not working)
    getMainWindow()?.focus()

    starting = false
    await updateState()
}

// prevent rapid changes
let navigationTimeout: NodeJS.Timeout | null = null
const navigationWait = 50
const presentationActions = {
    next: async () => {
        if (navigationTimeout) return
        if (stat && stat.position >= stat.slides) return

        await currentSlideshow!.next()

        navigationTimeout = setTimeout(() => {
            navigationTimeout = null
        }, navigationWait)
    },
    previous: async () => {
        if (navigationTimeout) return

        await currentSlideshow!.prev()

        navigationTimeout = setTimeout(() => {
            navigationTimeout = null
        }, navigationWait)
    },
    // black: () => {
    //     if (isPaused) currentSlideshow!.resume()
    //     else currentSlideshow!.pause()

    //     isPaused = !isPaused
    // },
    first: () => currentSlideshow!.first(),
    last: () => currentSlideshow!.last(),
    // goto: (index: number) => currentSlideshow!.goto(index),
    stop: () => stopSlideshow()
}

// jump to a slide (1-based) with the next/previous controls, which always exist.
// PowerPoint updates its position a moment AFTER a step, so the position is only trusted once it
// has stopped changing. Steps are counted once from that settled position (never re-evaluated in
// the middle of the move), then checked and corrected at most twice. A click that arrives during a
// jump only changes the target (the latest click wins).
let gotoTarget = 0
let gotoRunning = false

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// read the position until two reads in a row agree
async function settledStat() {
    let last: any = null
    for (let i = 0; i < 12; i++) {
        const fresh = await currentSlideshow?.stat()
        if (fresh?.slides && last && fresh.position === last.position) return fresh
        last = fresh
        await wait(120)
    }
    return last
}

async function gotoSlide(index: number) {
    gotoTarget = index
    if (gotoRunning) return
    gotoRunning = true

    try {
        for (let attempt = 0; attempt < 3 && currentSlideshow; attempt++) {
            const current = await settledStat()
            if (!current?.slides) break
            stat = current

            const target = Math.min(Math.max(Math.round(gotoTarget), 1), current.slides)
            const diff = target - (current.position || 1)
            if (diff === 0) break

            for (let i = 0; i < Math.abs(diff) && currentSlideshow; i++) {
                if (diff > 0) await currentSlideshow.next()
                else await currentSlideshow.prev()
                await wait(80)
            }
        }
    } finally {
        gotoRunning = false
    }
}

export async function presentationControl(data: { action: string; index?: number }) {
    if (!currentSlideshow) return

    if (data.action === "goto") {
        try {
            await gotoSlide(data.index || 1)
        } catch (err) {
            console.error("Could not go to slide:", err)
        }
        setTimeout(updateState)
        return
    }

    try {
        if (data.action in presentationActions) await presentationActions[data.action as keyof typeof presentationActions]()
        else console.error("MISSING PRESENTATION CONTROL")
    } catch (err) {
        console.error("Could not execute action:", err)
    }

    setTimeout(updateState)
}

let stateUpdater: NodeJS.Timeout | null = null
let stat: null | { state: string; position: number; slides: number } = null
// true once the slideshow window has actually been seen running, so we can detect when it ends
let sawViewing = false
let lastInfo: any = null
let lastInfoPath = ""
let lastInfoTime = 0
// check status often while the slideshow is running, so the output is cleared quickly when it is closed
const fastUpdateInterval = 500
async function updateState() {
    if (!currentSlideshow) return
    if (stateUpdater) clearTimeout(stateUpdater)
    const state: { id: string; stat: any; info: any; ended?: boolean } = { id: openedPresentation, stat: {}, info: {} }

    try {
        state.stat = await currentSlideshow?.stat()
        stat = state.stat
    } catch (err) {
        if (currentSlideshow) console.info("STAT", err)
        return
    }

    // slide titles/notes rarely change, so don't request them on every (fast) status check
    if (lastInfo && lastInfoPath === openedPresentation && Date.now() - lastInfoTime < 5000) {
        state.info = lastInfo
    } else {
        try {
            state.info = await currentSlideshow?.info()
            lastInfo = state.info
            lastInfoPath = openedPresentation
            lastInfoTime = Date.now()
        } catch (err) {
            if (currentSlideshow) console.info("INFO", err)
            return
        }
    }

    // the slideshow (and Presenter View) was closed: tell the app so the output stops showing the PowerPoint window
    if (state.stat?.state === "viewing") {
        sawViewing = true
    } else if (sawViewing) {
        sawViewing = false
        state.ended = true
        sendToMain(ToMain.PRESENTATION_STATE, state)
        endRemote()
        return
    }

    // return state
    sendToMain(ToMain.PRESENTATION_STATE, state)
    sendToRemote(state)

    // update state every once in a while in case presentation window is in focus
    if (stateUpdater) clearTimeout(stateUpdater)
    stateUpdater = setTimeout(updateState, sawViewing ? fastUpdateInterval : 5000)
}

// REMOTE (phone): send the position, title, notes and a picture of the slideshow
let previewSourceId = ""
export function setPresentationWindow(data: { id: string }) {
    previewSourceId = data?.id || ""
}

let lastImagePosition = -1
let lastImageTime = 0
let capturing = false
async function sendToRemote(state: { id: string; stat: any; info: any }) {
    if (!getConnections("REMOTE")) return

    const position: number = state.stat?.position || 0
    const data: { [key: string]: any } = {
        id: state.id,
        position,
        slides: state.stat?.slides || 0,
        title: state.info?.titles?.[position - 1] || "",
        notes: state.info?.notes?.[position - 1] || ""
    }

    const now = Date.now()
    if (previewSourceId && !capturing && (position !== lastImagePosition || now - lastImageTime > 1500)) {
        capturing = true
        lastImagePosition = position
        lastImageTime = now
        try {
            const sources = await desktopCapturer.getSources({ types: ["window"], thumbnailSize: { width: 640, height: 360 } })
            const source = sources.find((a) => a.id === previewSourceId)
            if (source && !source.thumbnail.isEmpty()) data.image = "data:image/jpeg;base64," + source.thumbnail.toJPEG(60).toString("base64")
        } catch (err) {
            console.info("Could not capture slideshow for remote:", err)
        }
        capturing = false
    }

    toServer("REMOTE", { channel: "PPT", data })
}

function endRemote() {
    previewSourceId = ""
    lastImagePosition = -1
    toServer("REMOTE", { channel: "PPT", data: { ended: true } })
}
