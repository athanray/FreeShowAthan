import { execFile } from "child_process"
import fs from "fs"
import path from "path"
import { promisify } from "util"
import { isWindows } from "../.."

// PowerPoint slide thumbnails without ever opening a slide show.
//
// PowerPoint's COM API can export slides straight from the (hidden) presentation
// editor: Slide.Export(path, "PNG", width, height). No SlideShowSettings.Run()
// is called, so nothing appears on any display.
//
// Used by the show list / project panel so a .pptx entry has a real slide preview
// instead of a generic icon, and to preview any slide of an opened deck.

const execFileAsync = promisify(execFile)

// The default export size for a slide (16:9-ish). Kept high enough to be sharp
// in the show list and slide grid, the CSS scales it down.
const DEFAULT_WIDTH = 640
const DEFAULT_HEIGHT = 360

/** Number of slides for a presentation file (cached per path + mtime). */
const slideCountCache = new Map<string, { count: number; mtimeMs: number }>()

export function getCachedSlideCount(inputPath: string): number {
    const cached = slideCountCache.get(inputPath)
    if (!cached) return 0
    try {
        if (fs.statSync(inputPath).mtimeMs === cached.mtimeMs) return cached.count
    } catch {
        // file missing: fall through
    }
    slideCountCache.delete(inputPath)
    return 0
}

/**
 * Export one slide (1-based) of a presentation to `outputPath` as PNG.
 * Returns true when the image file was written.
 *
 * One-shot PowerShell COM script: open with WithWindow=0 (hidden editor),
 * export the slide, close, quit. No slide show is started.
 */
export async function exportPptThumbnail(inputPath: string, outputPath: string, slide = 1, width = DEFAULT_WIDTH, height = DEFAULT_HEIGHT): Promise<boolean> {
    if (!isWindows) return false
    if (!inputPath || !outputPath) return false
    if (!fs.existsSync(inputPath)) return false

    // The editor might refuse to overwrite an existing file directly.
    try {
        if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath)
    } catch {
        // ignore, Export will report it
    }

    try {
        const script = buildScript(inputPath, outputPath, Math.max(1, Math.round(slide)), Math.max(1, Math.round(width)), Math.max(1, Math.round(height)))
        // The script is passed via -EncodedCommand to avoid any quoting issues
        // with paths that contain spaces or unicode characters.
        const encoded = Buffer.from(script, "utf16le").toString("base64")

        const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Sta", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
            timeout: 60000,
            windowsHide: true
        })

        const count = /SLIDES=(\d+)/.exec(stdout || "")?.[1]
        if (count) {
            const n = parseInt(count, 10)
            if (n > 0) slideCountCache.set(inputPath, { count: n, mtimeMs: fs.statSync(inputPath).mtimeMs })
        }
    } catch (error) {
        // PowerPoint may not be installed, or the file could not be opened.
        console.info("[PPT thumbnail]", (error as Error)?.message || error)
        return false
    }

    return fs.existsSync(outputPath)
}

function buildScript(inputPath: string, outputPath: string, slide: number, width: number, height: number): string {
    // Escape single quotes for PowerShell single-quoted string literals.
    const quote = (value: string) => value.replace(/'/g, "''")

    return `$ErrorActionPreference = 'Stop'
$in = '${quote(inputPath)}'
$out = '${quote(outputPath)}'
$index = ${slide}
$ppt = $null
try {
    $ppt = New-Object -ComObject PowerPoint.Application
    # Open(FileName, ReadOnly:=msoTrue, Untitled:=msoFalse, WithWindow:=msoFalse)
    # WithWindow=0 keeps the editing window hidden; no slide show is started.
    $pres = $ppt.Presentations.Open($in, -1, 0, 0)
    try {
        $count = [int]$pres.Slides.Count
        if ($count -gt 0) {
            if ($index -lt 1) { $index = 1 }
            if ($index -gt $count) { $index = $count }
            $s = $pres.Slides.Item($index)
            # Export(FileName, FilterName, ScaleWidth, ScaleHeight)
            $s.Export($out, 'PNG', ${width}, ${height}) | Out-Null
        }
        [Console]::Out.WriteLine('SLIDES=' + $count)
    } finally {
        try { $pres.Close() } catch { }
    }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
} finally {
    if ($ppt) {
        try { $ppt.Quit() } catch { }
        try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($ppt) } catch { }
    }
}`
}

/** Verify a path is a file PowerPoint can open. */
export function isPptFile(filePath: string): boolean {
    const ext = path.extname(filePath).slice(1).toLowerCase()
    return ext === "ppt" || ext === "pptx" || ext === "pptm"
}
