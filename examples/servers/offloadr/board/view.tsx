import { useEffect, useRef, useState } from "react";
import { firstValueFrom, type ObservedValueOf } from "rxjs";
import { capacityGet, projectsEvents, projectsGet, projectsList } from "@wyco/offloadr";

type Listed = ObservedValueOf<ReturnType<typeof projectsList>>["projects"][number];
type Project = ObservedValueOf<ReturnType<typeof projectsGet>>;
type Task = Project["tasks"][number];
type Capacity = ObservedValueOf<ReturnType<typeof capacityGet>>;

const STATUS: Record<Task["status"], { label: string; mark: string; tone: string }> = {
    needs_decision: { label: "Needs an answer", mark: "!", tone: "text-warn" },
    running: { label: "Working", mark: "●", tone: "text-accent" },
    queued: { label: "Queued", mark: "○", tone: "text-muted" },
    waiting: { label: "Waiting", mark: "○", tone: "text-muted" },
    accepted: { label: "Accepted", mark: "✓", tone: "text-good" },
    cancelled: { label: "Cancelled", mark: "–", tone: "text-muted" },
};

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const active = (p: Project) => p.progress.running + p.progress.queued > 0;

function TaskRow({ task }: { task: Task }) {
    const { label, mark, tone } = STATUS[task.status];
    const passed = task.criteria.filter((c) => c.verdict === "passed").length;
    const detail = [
        task.stage && task.stage[0].toUpperCase() + task.stage.slice(1),
        task.waitingFor.length > 0 && `After ${task.waitingFor.join(", ")}`,
        task.attempts > 0 && plural(task.attempts, "attempt"),
        task.attempts > 0 && `${passed} of ${plural(task.criteria.length, "criterion").replace("criterions", "criteria")} met`,
    ].filter(Boolean);
    return (
        <li className="flex items-baseline gap-3 border-0 border-b border-solid border-line py-2.5">
            <span aria-hidden className={`w-4 shrink-0 text-center font-semibold ${tone}`}>{mark}</span>
            <div className="min-w-0 grow">
                <div className="font-medium">{task.name}</div>
                {detail.length > 0 && <div className="text-sm text-muted">{detail.join(" · ")}</div>}
            </div>
            <span className={`shrink-0 text-sm ${tone}`}>{label}</span>
        </li>
    );
}

export default function Board() {
    const [projects, setProjects] = useState<Listed[] | null>(null);
    const [chosen, setChosen] = useState<string | null>(null);
    const [project, setProject] = useState<Project | null>(null);
    const [capacity, setCapacity] = useState<Capacity | null>(null);
    const [error, setError] = useState<string | null>(null);
    const selected = chosen ?? projects?.find((p) => p.progress.running > 0)?.id ?? projects?.at(-1)?.id ?? null;
    // The automatic choice must not jump to another project while someone is reading
    const settled = useRef<string | null>(null);
    if (chosen) {
        settled.current = chosen;
    } else {
        settled.current ??= selected;
    }
    const id = settled.current;

    useEffect(() => {
        let stopped = false;
        let timer = 0;
        let shown: Project | null = null;
        let ticks = 0;
        // One request at a time: read a snapshot, then ask only whether anything came after it
        const tick = async () => {
            if (!document.hidden || ticks === 0) {
                try {
                    if (ticks++ % 5 === 0) {
                        setProjects((await firstValueFrom(projectsList({}))).projects);
                    }
                    if (id) {
                        const news = shown && (await firstValueFrom(projectsEvents({ projectId: id, after: shown.cursor, limit: 1 })));
                        if (!news || news.events.length > 0) {
                            shown = await firstValueFrom(projectsGet({ projectId: id }));
                        }
                        const now = await firstValueFrom(capacityGet({}));
                        if (stopped) {
                            return;
                        }
                        setProject(shown);
                        setCapacity(now);
                    }
                    setError(null);
                } catch (err) {
                    setError(err instanceof Error ? err.message : String(err));
                }
            }
            if (!stopped) {
                timer = window.setTimeout(tick, !id || (shown && active(shown)) ? 2000 : 8000);
            }
        };
        void tick();
        return () => {
            stopped = true;
            clearTimeout(timer);
        };
    }, [id]);

    const failure = error && <p className="bad" role="alert">Can't reach offloadr: {error}</p>;
    if (!projects) {
        return failure || <p className="muted">Loading projects…</p>;
    }
    if (projects.length === 0) {
        return <p className="muted">No projects yet. Ask your agent to start one with offloadr.</p>;
    }
    const current = project?.id === id ? project : null;
    const { total = 0, accepted = 0, needsDecision = 0 } = current?.progress ?? {};
    return (
        <div>
            {failure}
            {projects.length > 1 && (
                <label className="mb-4">
                    Project
                    <select value={id ?? ""} onChange={(e) => setChosen(e.target.value)}>
                        {projects.map((p) => (
                            <option key={p.id} value={p.id}>
                                {p.name} ({p.progress.accepted}/{p.progress.total})
                            </option>
                        ))}
                    </select>
                </label>
            )}
            {capacity?.problem && (
                <div className="card mb-4" role="status">
                    <strong className="warn">The model isn't answering.</strong> Tasks wait and continue when it is back.
                    <details className="mt-1 text-sm text-muted">
                        <summary>What it said</summary>
                        {capacity.problem}
                    </details>
                </div>
            )}
            {current && (
                <>
                    {projects.length === 1 && <h1>{current.name}</h1>}
                    <div className="mb-1 flex flex-wrap items-baseline justify-between gap-x-4">
                        <span><span className="big">{accepted}</span> of {plural(total, "task")} accepted</span>
                        {needsDecision > 0 && (
                            <span className="warn">{needsDecision === 1 ? "1 needs an answer" : `${needsDecision} need answers`}</span>
                        )}
                    </div>
                    <progress className="mb-3" value={accepted} max={Math.max(1, total)} aria-label="Tasks accepted" />
                    <ul className="m-0 list-none p-0">
                        {current.tasks.map((t) => <TaskRow key={t.id} task={t} />)}
                    </ul>
                    {current.publishError ? (
                        <p className="bad mt-4">{current.publishError}</p>
                    ) : (
                        current.branch && <p className="muted mt-4">Finished work is on the branch <code>{current.branch}</code></p>
                    )}
                </>
            )}
        </div>
    );
}
