import { get } from "svelte/store"
import { uid } from "uid"
import type { Project, ProjectShowRef } from "../../../types/Projects"
import { activeProject, activeShow, categories, projects, projectView, shows, showsCache, templates } from "../../stores"
import { newToast } from "../../utils/common"
import { clone } from "./array"
import { history } from "./history"
import { loadShows } from "./setShow"
import { checkName } from "./show"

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
// - every show becomes its own private show (a full copy, only used in the new project), so any part can be edited without changing the database
// - sections, media, presentations and audio stay the same
export async function copyProjectAsNext(projectId: string | undefined) {
    const source: Project | undefined = projectId ? get(projects)[projectId] : undefined
    if (!source) return

    const items: ProjectShowRef[] = clone(source.shows || [])
    const showIds = items.filter((a) => (a.type === undefined || a.type === "show") && get(shows)[a.id]).map((a) => a.id)
    await loadShows(showIds)

    let copied = 0
    const newItems: ProjectShowRef[] = items.map((item) => {
        delete (item as any).played
        if (item.type !== undefined && item.type !== "show") return item

        const original = get(showsCache)[item.id]
        if (!original || !get(shows)[item.id]) return item

        const show = clone(original)
        show.name = checkName(show.name)
        delete show.locked

        // private shows ignore the category template, so keep the look the original had from it
        if (!show.private) {
            const categoryTemplate = get(categories)[show.category || ""]?.template
            if (categoryTemplate && get(templates)[categoryTemplate]) {
                if (!show.settings) show.settings = {} as any
                show.settings.template = categoryTemplate
            }
        }
        show.private = true
        if (!show.timestamps) show.timestamps = { created: Date.now(), modified: Date.now(), used: null }
        else show.timestamps.modified = Date.now()

        const newId = uid()
        history({ id: "UPDATE", newData: { data: show, remember: { project: null } }, oldData: { id: newId }, location: { page: "show", id: "show" } })
        copied++
        return { ...item, id: newId }
    })

    const name = getNextName(source.name || "")
    const newId = uid()
    const project: Project = { name, created: Date.now(), used: Date.now(), parent: source.parent || "/", shows: newItems }
    history({ id: "UPDATE", newData: { data: project }, oldData: { id: newId }, location: { page: "show", id: "project" } })

    activeProject.set(newId)
    projectView.set(false)
    activeShow.set(null)

    newToast(`${name}: ${copied} private shows`)
}
