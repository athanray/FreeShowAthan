import { spawn, type ChildProcessWithoutNullStreams } from "child_process"
import { app, screen } from "electron"
import path from "path"
import { isProd } from "../.."
import { ToMain } from "../../../types/IPC/ToMain"
import { sendToMain } from "../../IPC/main"
import { OutputHelper } from "../OutputHelper"

// Native PowerPoint integration (the way EasyWorship does it):
// a real PowerPoint instance is driven over COM, its editor window is kept hidden,
// the slide show window is moved onto the audience output and commands travel over a JSON pipe.
// This module is the Electron side of that pipe; powerpoint-host.ps1 is the PowerShell side.

const WINDOWS = process.platform === "win32"

type HostEvent = {
    event: "listening" | "ready" | "opened" | "started" | "slide" | "state" | "placed" | "geometry" | "closed" | "error"
    message?: string
    version?: string
    slides?: number
    position?: number
    total?: number
    state?: number
    hwnd?: number
    x?: number
    y?: number
    width?: number
    height?: number
}

type Bounds = { x: number; y: number; width: number; height: number }

let host: ChildProcessWithoutNullStreams | null = null
let hostListening = false
let outBuffer = ""
let pending: string[] = []
let version = ""
let hostClosing = false

let currentPath = ""
let slides = 0
let position = 0
let showState: "idle" | "starting" | "running" | "paused" | "black" | "closed" = "idle"
let closedListener: (() => void) | null = null

export function onNativeClosed(listener: () => void) {
    closedListener = listener
}

const waiters: { match: (event: HostEvent) => boolean; resolve: (event: HostEvent) => void; timer: NodeJS.Timeout }[] = []

function hostScriptPath() {
    return isProd ? path.join(process.resourcesPath, "ppt", "powerpoint-host.ps1") : path.join(app.getAppPath(), "src", "electron", "output", "ppt", "powerpoint-host.ps1")
}

function emitState() {
    if (!currentPath) return

    sendToMain(ToMain.PRESENTATION_STATE, {
        id: currentPath,
        stat: { state: showState, position, slides },
        info: {},
        // tell the app the slideshow is over, so the output is cleared (same as Controller mode)
        ...(showState === "closed" ? { ended: true } : {})
    })
}

function onHostEvent(event: HostEvent) {
    for (let i = waiters.length - 1; i >= 0; i--) {
        const waiter = waiters[i]
        if (!waiter.match(event)) continue

        clearTimeout(waiter.timer)
        waiters.splice(i, 1)
        waiter.resolve(event)
    }

    switch (event.event) {
        case "listening":
            hostListening = true
            flushPending()
            break
        case "ready":
            version = event.version || ""
            break
        case "opened":
            slides = event.slides || 0
            position = 0
            break
        case "started":
            position = event.position || 1
            if (position < 1) position = 1
            showState = "running"
            break
        case "slide":
            position = event.position || position
            if (showState === "idle" || showState === "starting") showState = "running"
            emitState()
            break
        case "state":
            if (event.state === 2) showState = "paused"
            else if (event.state === 3) showState = "black"
            else if (event.state === 4) showState = "black"
            else if (event.state === 5) showState = "closed"
            else if (event.state === 1) showState = "running"
            break
        case "closed":
            position = 0
            showState = "closed"
            emitState()
            closedListener?.()
            break
        case "error":
            console.error("[PPT native]", event.message)
            sendToMain(ToMain.ALERT, `PowerPoint: ${event.message}`)
            break
    }
}

function readHostOutput(chunk: Buffer | string) {
    outBuffer += chunk.toString()
    let index = outBuffer.indexOf("\n")
    while (index >= 0) {
        const line = outBuffer.slice(0, index).trim()
        outBuffer = outBuffer.slice(index + 1)

        if (line) {
            try {
                onHostEvent(JSON.parse(line) as HostEvent)
            } catch {
                // PowerShell may print a banner or a stray line; ignore it
            }
        }
        index = outBuffer.indexOf("\n")
    }
}

function waitFor(match: (event: HostEvent) => boolean, timeout: number) {
    return new Promise<HostEvent>((resolve, reject) => {
        const waiter = {
            match,
            resolve,
            timer: setTimeout(() => {
                const index = waiters.indexOf(waiter)
                if (index >= 0) waiters.splice(index, 1)
                reject(new Error("PowerPoint host timed out"))
            }, timeout)
        }
        waiters.push(waiter)
    })
}

function flushPending() {
    if (!host?.stdin.writable) return

    try {
        for (const line of pending) host.stdin.write(line + "\n")
    } catch (error) {
        console.error("[PPT native] could not write to host:", error)
    }
    pending = []
}

function sendCommand(command: Record<string, unknown>) {
    const line = JSON.stringify(command)
    try {
        if (hostListening && host?.stdin.writable) host.stdin.write(line + "\n")
        else pending.push(line)
    } catch (error) {
        console.error("[PPT native] could not write to host:", error)
    }
}

async function ensureHost() {
    if (!WINDOWS) return false
    if (host && !host.killed && hostListening) return true
    if (host) teardownHost()

    const script = hostScriptPath()
    const proc = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Sta", "-ExecutionPolicy", "Bypass", "-File", script], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
    })
    host = proc

    hostListening = false
    outBuffer = ""
    pending = []

    // without these, a write to a dead host (EPIPE) is an uncaught exception that crashes the whole app
    proc.on("error", (error) => console.error("[PPT native] host error:", error))
    proc.stdin.on("error", (error) => console.error("[PPT native] host stdin error:", error))
    proc.stdout.on("error", () => {})
    proc.stderr.on("error", () => {})

    proc.stdout.on("data", readHostOutput)
    proc.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString().trim()
        if (text) console.info("[PPT native]", text)
    })

    proc.on("exit", (code) => {
        // a teardown + respawn can leave this handler running after a newer host exists
        if (host !== proc) return

        host = null
        hostListening = false
        pending = []

        if (showState === "running" || showState === "starting" || showState === "paused" || showState === "black") {
            showState = "closed"
            position = 0
            emitState()
            closedListener?.()
        }

        if (!hostClosing && code !== 0) console.error("[PPT native] host exited with code", code)
    })

    try {
        await waitFor((event) => event.event === "listening", 20000)
        return true
    } catch (error) {
        console.error("[PPT native] could not start host:", error)
        sendToMain(ToMain.ALERT, "PowerPoint host tidak bisa dijalankan. Pastikan PowerShell tersedia.")
        teardownHost()
        return false
    }
}

function teardownHost() {
    if (!host) return

    const dying = host
    try {
        dying.stdin.end()
    } catch {
        // already gone
    }
    try {
        dying.stdout.removeAllListeners()
        dying.stderr.removeAllListeners()
        dying.kill()
    } catch {
        // already gone
    }

    host = null
    hostListening = false
    outBuffer = ""
    pending = []
}

// Pick the audience output (largest visible output window) and convert to physical pixels,
// because SetWindowPos works in physical pixels while Electron window bounds are in DIP.
function getTargetBounds(): Bounds | null {
    try {
        const outputs = OutputHelper.getAllOutputs().filter((output) => output.window && !output.window.isDestroyed() && output.window.isVisible())

        if (!outputs.length) {
            // no visible output yet: prefer a secondary display over the main (control) screen
            const primary = screen.getPrimaryDisplay()
            const display = screen.getAllDisplays().find((d) => d.id !== primary.id) || primary
            return screen.dipToScreenRect(null, display.bounds)
        }

        let best = outputs[0]
        let bestArea = 0
        for (const output of outputs) {
            const bounds = output.window!.getBounds()
            const area = bounds.width * bounds.height
            if (area > bestArea) {
                bestArea = area
                best = output
            }
        }

        return screen.dipToScreenRect(null, best.window!.getBounds())
    } catch (error) {
        console.error("[PPT native] could not resolve output bounds:", error)
        return null
    }
}

export function isNativeAvailable() {
    return WINDOWS
}

export function isNativeActive() {
    return !!currentPath && (showState === "starting" || showState === "running" || showState === "paused" || showState === "black")
}

export function getNativeStatus() {
    return { path: currentPath, slides, position, state: showState, version }
}

export async function startNativePresentation(filePath: string, presenterView = false) {
    if (!WINDOWS) {
        sendToMain(ToMain.ALERT, "Presentasi native hanya tersedia di Windows.")
        return false
    }
    if (!filePath) return false

    const ready = await ensureHost()
    if (!ready) return false

    currentPath = filePath
    showState = "starting"
    slides = 0
    position = 0

    try {
        const bounds = getTargetBounds()
        if (bounds) sendCommand({ cmd: "place", ...bounds, borderless: true, topmost: false })

        const opened = waitFor((event) => event.event === "opened" || event.event === "error", 90000)
        sendCommand({ cmd: "open", path: filePath })

        const openedEvent = await opened
        if (openedEvent.event === "error") {
            showState = "closed"
            emitState()
            return false
        }

        slides = openedEvent.slides || 0

        const started = waitFor((event) => event.event === "started" || event.event === "error", 45000)
        // Presenter View is a native PowerPoint window (class "PodiumParent") opened next to the show window
        sendCommand({ cmd: "start", slide: 1, presenterView: !!presenterView })

        const startedEvent = await started
        if (startedEvent.event === "error") {
            showState = "closed"
            emitState()
            return false
        }

        position = startedEvent.position && startedEvent.position > 0 ? startedEvent.position : 1
        showState = "running"
        emitState()

        return true
    } catch (error) {
        console.error("[PPT native] start failed:", error)
        sendToMain(ToMain.ALERT, "PowerPoint tidak merespons saat membuka presentasi.")
        showState = "closed"
        emitState()
        return false
    }
}

export async function nativeControl(action: string, slide?: number) {
    if (!currentPath) return

    const commands: Record<string, Record<string, unknown> | null> = {
        next: { cmd: "next" },
        previous: { cmd: "prev" },
        prev: { cmd: "prev" },
        first: { cmd: "goto", slide: 1 },
        last: { cmd: "goto", slide: Math.max(slides, 1) },
        black: { cmd: "black" },
        unblack: { cmd: "unblack" },
        pause: { cmd: "pause" },
        resume: { cmd: "resume" },
        stop: { cmd: "close" }
    }

    // explicit slide jump (used by the Presenter View controls / API)
    if (action === "goto" && slide && slide > 0) {
        sendCommand({ cmd: "goto", slide: Math.min(Math.max(slide, 1), Math.max(slides, 1)) })
        return
    }

    const command = commands[action]
    if (!command) return

    if (action === "stop") {
        showState = "closed"
        position = 0
        emitState()
    }

    sendCommand(command)
}

export function stopNativePresentation() {
    if (!host) return
    sendCommand({ cmd: "close" })
    showState = "closed"
    position = 0
    emitState()
}

export function shutdownNativePresentation() {
    if (!host) return

    hostClosing = true
    try {
        sendCommand({ cmd: "quit" })
    } catch {
        // ignore
    }

    const dying = host
    setTimeout(() => {
        try {
            dying.kill()
        } catch {
            // already gone
        }
    }, 1500)

    currentPath = ""
    showState = "idle"
    version = ""
    host = null
    hostListening = false
    pending = []
}
