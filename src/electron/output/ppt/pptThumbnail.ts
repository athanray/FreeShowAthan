import { execFile } from "child_process"
import fs from "fs"
import path from "path"
import { isWindows } from "../.."

// PowerPoint slide thumbnails without ever opening a slide show.
//
// PowerPoint's COM API exports slides straight from a hidden, read-only presentation:
// Slide.Export(path, "PNG", width, height). No SlideShowSettings.Run() is called.
//
// Safety (this runs while a service may be live):
// - an already running PowerPoint (e.g. the Controller slideshow) is reused and NEVER quit
// - a presentation that is already open is exported from but NEVER closed
// - only one export runs at a time (queue), so PowerPoint is never hit in parallel

const DEFAULT_WIDTH = 640
const DEFAULT_HEIGHT = 360

export function isPptFile(filePath: string): boolean {
    const ext = path.extname(filePath).slice(1).toLowerCase()
    return ext === "ppt" || ext === "pptx" || ext === "pptm"
}

// ---------- serialised queue ----------

let queue: Promise<unknown> = Promise.resolve()
function enqueue<T>(job: () => Promise<T>): Promise<T> {
    const result = queue.then(job, job)
    queue = result.catch(() => null)
    return result
}

// ---------- single slide (show list / project thumbnail) ----------

/** Export slide 1 of a presentation to `outputPath` as PNG. Returns true when the file was written. */
export function exportPptThumbnail(inputPath: string, outputPath: string, width = DEFAULT_WIDTH, height = DEFAULT_HEIGHT): Promise<boolean> {
    if (!isWindows || !inputPath || !outputPath || !fs.existsSync(inputPath)) return Promise.resolve(false)

    return enqueue(async () => {
        try {
            if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath)
        } catch {
            // ignore, Export will report it
        }

        await runScript({ FS_PPT_FILE: inputPath, FS_PPT_OUT: outputPath, FS_PPT_MODE: "first", FS_PPT_WIDTH: String(width), FS_PPT_HEIGHT: String(height) })
        return fs.existsSync(outputPath)
    })
}

// ---------- all slides (PowerPoint panel grid) ----------

export type PptSlides = { slides: string[]; ratio: number } | null
const GRID_WIDTH = 480
const gridInFlight = new Map<string, Promise<PptSlides>>()

/** Export every slide as a small PNG into a cache folder (reused while the file is unchanged). */
export function getPptSlides(inputPath: string, cacheRoot: string): Promise<PptSlides> {
    if (!isWindows || !inputPath || !fs.existsSync(inputPath)) return Promise.resolve(null)

    const running = gridInFlight.get(inputPath)
    if (running) return running

    const job = enqueue(() => exportAllSlides(inputPath, cacheRoot)).catch(() => null)
    gridInFlight.set(inputPath, job)
    job.finally(() => gridInFlight.delete(inputPath))
    return job
}

async function exportAllSlides(inputPath: string, cacheRoot: string): Promise<PptSlides> {
    const stat = fs.statSync(inputPath)
    const key = `${hash(inputPath)}-${Math.round(stat.mtimeMs)}-${stat.size}-${GRID_WIDTH}`
    const folder = path.join(cacheRoot, "ppt-slides", key)
    const doneFile = path.join(folder, "done.json")

    const cached = readDone(doneFile, folder)
    if (cached) return cached

    fs.rmSync(folder, { recursive: true, force: true })
    fs.mkdirSync(folder, { recursive: true })

    const stdout = await runScript({ FS_PPT_FILE: inputPath, FS_PPT_OUT: folder, FS_PPT_MODE: "all", FS_PPT_WIDTH: String(GRID_WIDTH), FS_PPT_HEIGHT: "0" })

    const match = /RESULT:(\d+):([\d.]+)/.exec(stdout)
    if (!match) return null

    fs.writeFileSync(doneFile, JSON.stringify({ count: Number(match[1]), ratio: Number(match[2]) || 16 / 9 }))
    return readDone(doneFile, folder)
}

function readDone(doneFile: string, folder: string): PptSlides {
    try {
        if (!fs.existsSync(doneFile)) return null
        const { count, ratio } = JSON.parse(fs.readFileSync(doneFile, "utf8"))
        const slides = Array.from({ length: count }, (_, i) => path.join(folder, `slide-${i + 1}.png`))
        if (!count || slides.some((file) => !fs.existsSync(file))) return null
        return { slides, ratio }
    } catch {
        return null
    }
}

function hash(str: string) {
    let h = 0
    for (let i = 0; i < str.length; i++) h = ((h << 5) - h + str.charCodeAt(i)) | 0
    return Math.abs(h)
}

// ---------- PowerShell COM script ----------

// file / folder come from environment variables, so there is no quoting problem with spaces or unicode
const SCRIPT = `
$ErrorActionPreference = "Stop"
$src = $env:FS_PPT_FILE
$out = $env:FS_PPT_OUT
$mode = $env:FS_PPT_MODE
$w = [int]$env:FS_PPT_WIDTH
$h = [int]$env:FS_PPT_HEIGHT
$ppt = $null; $pres = $null; $opened = $false; $startedApp = $false
try {
    # reuse a running PowerPoint (a live slideshow must never be touched)
    try { $ppt = [Runtime.InteropServices.Marshal]::GetActiveObject("PowerPoint.Application") } catch { $ppt = $null }
    if (-not $ppt) { $ppt = New-Object -ComObject PowerPoint.Application; $startedApp = $true }

    foreach ($p in $ppt.Presentations) { if ($p.FullName -eq $src) { $pres = $p } }
    if (-not $pres) {
        # Open(FileName, ReadOnly, Untitled, WithWindow): read-only and no window, so no editor and no save prompt
        $pres = $ppt.Presentations.Open($src, -1, 0, 0)
        $opened = $true
    }

    $ratio = $pres.PageSetup.SlideWidth / $pres.PageSetup.SlideHeight
    if ($h -le 0) { $h = [int]([math]::Round($w / $ratio)) }
    $count = [int]$pres.Slides.Count

    if ($mode -eq "first") {
        if ($count -gt 0) { $pres.Slides.Item(1).Export($out, "PNG", $w, $h) | Out-Null }
    } else {
        for ($i = 1; $i -le $count; $i++) {
            $pres.Slides.Item($i).Export((Join-Path $out ("slide-" + $i + ".png")), "PNG", $w, $h) | Out-Null
        }
    }
    [Console]::Out.WriteLine("RESULT:" + $count + ":" + $ratio.ToString([Globalization.CultureInfo]::InvariantCulture))
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
} finally {
    if ($opened -and $pres) { try { $pres.Saved = -1; $pres.Close() } catch { } }
    # only quit an instance that this script started itself and that has nothing open
    if ($startedApp -and $ppt) {
        try { if ($ppt.Presentations.Count -eq 0) { $ppt.Quit() } } catch { }
        try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($ppt) } catch { }
    }
}
`
const encodedScript = Buffer.from(SCRIPT, "utf16le").toString("base64")

function runScript(env: Record<string, string>): Promise<string> {
    return new Promise((resolve) => {
        execFile(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-Sta", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodedScript],
            { windowsHide: true, timeout: 120000, env: { ...process.env, ...env } },
            (error, stdout) => {
                // PowerPoint may not be installed, or the file could not be opened
                if (error) console.info("[PPT thumbnail]", error.message)
                resolve(stdout || "")
            }
        )
    })
}
