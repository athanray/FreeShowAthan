import { get } from "svelte/store"
import { uid } from "uid"
import type { Project, ProjectShowRef } from "../../../types/Projects"
import type { Show } from "../../../types/Show"
import { convertText } from "../../converters/txt"
import { activeProject, activeShow, projects, projectView, shows } from "../../stores"
import { newToast } from "../../utils/common"
import { clone } from "./array"
import { history } from "./history"

// the new project gets the date one week later if the name starts with a date (YYYY-MM-DD), otherwise " (new)" is added
function getNextName(name: string) {
    const match = name.match(/^(\d{4})-(\d{2})-(\d{2})(.*)$/)
    if (!match) return name + " (new)"

    const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + 7))
    if (isNaN(date.getTime())) return name + " (new)"

    const pad = (n: number) => String(n).padStart(2, "0")
    return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}${match[4]}`
}

// Copies a project as the framework for the next service:
// - shows from the database, sections, media, presentations and audio stay the same
// - private shows (the songs) are replaced by an empty private show marked "[GANTI]" to be filled in with the new song
export function copyProjectAsNext(projectId: string | undefined) {
    const source: Project | undefined = projectId ? get(projects)[projectId] : undefined
    if (!source) return

    const newShows: { id: string; show: Show }[] = []
    const items: ProjectShowRef[] = clone(source.shows || []).map((item: ProjectShowRef) => {
        delete (item as any).played
        if (item.type !== "show" && item.type !== undefined) return item

        const show = get(shows)[item.id]
        if (!show?.private) return item

        const oldName = show.name || ""
        const created = convertText({ name: `[GANTI] ${oldName}`, text: `GANTI LAGU\n${oldName}`, isPrivate: true, noFormatting: true, returnData: true })
        newShows.push(created)
        return { ...item, id: created.id }
    })

    if (newShows.length) history({ id: "SHOWS", newData: { data: newShows, projectImport: true } })

    const name = getNextName(source.name || "")
    const newId = uid()
    const project: Project = { name, created: Date.now(), used: Date.now(), parent: source.parent || "/", shows: items }
    history({ id: "UPDATE", newData: { data: project }, oldData: { id: newId }, location: { page: "show", id: "project" } })

    activeProject.set(newId)
    projectView.set(false)
    activeShow.set(null)

    newToast(`${name}: ${newShows.length} songs to replace`)
}
