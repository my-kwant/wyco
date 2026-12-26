import type { ApplicationManifest } from "@wyco/core";
import type { AppRecord, WycoGate } from "../gate/gate.js";
import type { RenderChecker, RenderReport } from "../preview/render-check.js";
import type { ComponentBuilder } from "./components.js";
import type { RevisionProposal } from "./revisions.js";
import type { ComponentName } from "./sessions.js";
import { TurnQueue } from "./turns.js";

const COMPONENT_NAMES: readonly ComponentName[] = ["watcher", "view"];

type Sources = Partial<Record<ComponentName, string>>;
type ViewCheck = NonNullable<RevisionProposal["viewCheck"]>;

/** What an agent sends once it has written an app, or a part of one. */
export interface Submission {
    watcher?: unknown;
    view?: unknown;
    props?: Record<string, unknown>;
    /** Made-up source values for the render check, by capability id or stream name. */
    sample_data?: Record<string, unknown>;
    session_id?: string;
}

export interface SubmissionAnswer {
    status: 200 | 202 | 400;
    response: object;
}

interface BuiltParts {
    files: RevisionProposal["files"];
    /** Why a part that was just sent does not build. */
    diagnostics: Record<string, string[]>;
    /** Parts sent earlier or not at all, which can still be worked on. */
    unfinished: Record<string, string[]>;
    warnings: string[];
}

interface ViewReport {
    warnings?: string[];
    render?: RenderReport;
}

function refuse(diagnostics: Record<string, string[]>, report: ViewReport = {}): SubmissionAnswer {
    return { status: 400, response: { ok: false, diagnostics, ...report } };
}

/** Builds and checks what agents submit, and proposes it as an update once every part works. */
export class SubmissionQueue {
    /** One submission at a time per app, so parts sent together end up in the same update. */
    private readonly turns = new TurnQueue();

    /** The last view checked for each app, for updates that only change its other parts. */
    private readonly checkedViews = new Map<string, { bundle: string; status: ViewCheck }>();

    constructor(
        private readonly gate: WycoGate,
        private readonly components: ComponentBuilder,
        /** Opens submitted views with made-up data. Without one, views are not checked. */
        private readonly renderChecker?: RenderChecker,
    ) {}

    submit(appId: string, actor: "agent" | "shell", submission: Submission): Promise<SubmissionAnswer> {
        return this.turns.run(appId, () => this.submitNow(appId, actor, submission));
    }

    private async submitNow(
        appId: string,
        actor: "agent" | "shell",
        submission: Submission,
    ): Promise<SubmissionAnswer> {
        // Read once: the plan or the active revision may change while this builds
        const record = this.gate.getApp(appId)!;
        const manifest = record.plannedManifest;
        const previous = record.active;

        const submitted: Sources = {};
        for (const name of COMPONENT_NAMES) {
            const source = submission[name];
            if (typeof source === "string") {
                submitted[name] = source;
            }
        }

        const { files, diagnostics, unfinished, warnings } = await this.buildParts(
            manifest,
            record.sources,
            submitted,
        );

        const renderInput = {
            manifest,
            registry: this.gate.registry.descriptorsMap(),
            // Not the saved props: those can come from the user
            props: submission.props,
            sampleData: submission.sample_data,
        };
        const sampleProblems = this.renderChecker?.sampleProblems(renderInput) ?? [];
        if (sampleProblems.length > 0) {
            diagnostics.sample_data = sampleProblems;
        }
        if (Object.keys(diagnostics).length > 0) {
            return refuse(diagnostics);
        }

        const report: ViewReport = {};
        if (submitted.view !== undefined && files.view) {
            if (warnings.length > 0) {
                report.warnings = warnings;
            }
            if (this.renderChecker) {
                report.render = await this.renderChecker.check({ ...renderInput, bundle: files.view.bundle });
            }
        }

        // Other problems are only reported: made-up data can look wrong where real data would not
        if (report.render?.status === "broken") {
            const view = [
                ...(report.render.problems ?? []),
                "The view was opened with made-up data and was unusable, so this update was not accepted. If it needs particular values to show anything, supply them in sample_data.",
            ];
            return refuse({ view }, report);
        }
        if (files.view && report.render) {
            const { status } = report.render;
            this.checkedViews.set(appId, { bundle: files.view.bundle, status });
        }

        this.gate.saveDraft(appId, submitted);
        const response: Record<string, unknown> = {
            ok: true,
            compiled: Object.keys(files),
            ...report,
        };

        if (Object.keys(unfinished).length > 0) {
            response.update = "unfinished";
            response.unfinished = unfinished;
        } else {
            const update = this.gate.submitUpdate(appId, {
                parentId: previous?.id ?? null,
                manifest,
                files,
                viewCheck: files.view && this.viewCheckOf(record, files.view.bundle),
                actorId: submission.session_id,
            });
            response.update = update.status;
            response.revision_id = update.revision.id;
        }

        return this.applyProps(appId, actor, submission, response);
    }

    /** Builds what was sent, and what was sent earlier for the other parts of the app. */
    private async buildParts(
        manifest: ApplicationManifest,
        saved: Sources,
        submitted: Sources,
    ): Promise<BuiltParts> {
        const parts: BuiltParts = { files: {}, diagnostics: {}, unfinished: {}, warnings: [] };

        for (const name of COMPONENT_NAMES) {
            const isSubmitted = submitted[name] !== undefined;
            if (!isSubmitted && !manifest.components[name]) {
                continue;
            }

            const source = submitted[name] ?? saved[name];
            if (source === undefined) {
                parts.unfinished[name] = ["No source submitted yet"];
                continue;
            }

            const res = await this.components.build(name, manifest, source);
            if (res.ok && res.code) {
                parts.files[name] = { source, bundle: res.code };
            } else if (isSubmitted) {
                parts.diagnostics[name] = res.diagnostics;
            } else {
                // Sent earlier, and no longer fits the plan: the rest can still be worked on
                parts.unfinished[name] = res.diagnostics;
            }

            if (name === "view" && isSubmitted) {
                parts.warnings = res.warnings ?? [];
            }
        }
        return parts;
    }

    /** What is known about a built view, from its own check or from a revision that has the same one. */
    private viewCheckOf(record: AppRecord, bundle: string): ViewCheck {
        const last = this.checkedViews.get(record.id);
        if (last?.bundle === bundle) {
            return last.status;
        }

        const same = [record.waiting?.revision, record.active].find(
            (revision) => revision?.files.view?.bundle === bundle,
        );
        return same?.view_check ?? "not_checked";
    }

    /** The source was accepted either way, so a problem with the props is reported beside it. */
    private applyProps(
        appId: string,
        actor: "agent" | "shell",
        { props, session_id }: Submission,
        response: Record<string, unknown>,
    ): SubmissionAnswer {
        if (!props || typeof props !== "object" || Array.isArray(props)) {
            return { status: 200, response };
        }

        const result = this.gate.updateAppProps({ appId, props, actor, actorId: session_id });
        if (result.status === "ok") {
            return { status: 200, response };
        }

        response.props_status = result.status;
        if (result.status === "error") {
            response.props_error = result.message;
            return { status: 200, response };
        }
        response.request_id = result.request_id;
        return { status: 202, response };
    }
}
