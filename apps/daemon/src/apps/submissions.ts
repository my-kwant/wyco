import { COMPONENT_NAMES, type ComponentName, type Requester } from "@wyco/core";
import {
    environmentIds,
    environmentsToSave,
    resolveEnvironments,
    type DescribedEnvironment,
} from "../gate/environments.js";
import type { AppRecord, WycoGate } from "../gate/gate.js";
import type { RenderChecker, RenderReport } from "../preview/render-check.js";
import { buildComponent } from "./components.js";
import { RevisionError, type RevisionProposal } from "./revisions.js";
import type { SlotProvider } from "./slots.js";
import { TurnQueue } from "./turns.js";

type Sources = Partial<Record<ComponentName, string>>;
type ViewCheck = NonNullable<RevisionProposal["viewCheck"]>;
type Resolved = Partial<Record<ComponentName, DescribedEnvironment>>;

/** What an agent sends once it has written an app, or a part of one. */
export interface Submission {
    watcher?: unknown;
    view?: unknown;
    props?: Record<string, unknown>;
    /** Made-up source values for the render check, by capability id or stream name. */
    sample_data?: Record<string, unknown>;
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
        /** Opens submitted views with made-up data. Without one, views are not checked. */
        private readonly renderChecker?: RenderChecker,
    ) {}

    submit(appId: string, by: Requester, submission: Submission): Promise<SubmissionAnswer> {
        const slot = this.gate.getApp(appId)?.slot;
        return this.turns.run(appId, () => this.submitNow(appId, slot, by, submission));
    }

    /** Throws if the app was removed, also if another one has its ID by now. */
    private mustStillHave(appId: string, slot: SlotProvider | undefined): AppRecord {
        const record = this.gate.getApp(appId);
        if (!record || record.slot !== slot) {
            throw new RevisionError("NOT_FOUND", `The user removed "${appId}". Ask them before you plan it again`);
        }
        return record;
    }

    private async submitNow(
        appId: string,
        slot: SlotProvider | undefined,
        by: Requester,
        submission: Submission,
    ): Promise<SubmissionAnswer> {
        // Read once: the plan or the active revision may change while this builds
        const record = this.mustStillHave(appId, slot);
        const manifest = record.plannedManifest;
        const previous = record.active;

        const submitted: Sources = {};
        for (const name of COMPONENT_NAMES) {
            const source = submission[name];
            if (typeof source === "string") {
                submitted[name] = source;
            }
        }

        let environments: Resolved;
        try {
            environments = resolveEnvironments(manifest, this.gate.registry);
        } catch (err) {
            // Something it uses was there when it was planned, and is not now
            return refuse({ manifest: [err instanceof Error ? err.message : String(err)] });
        }
        const { files, diagnostics, unfinished, warnings } = await this.buildParts(
            environments,
            record.sources,
            submitted,
        );

        const renderInput = environments.view && {
            environment: environments.view,
            // Not the saved props: those can come from the user
            props: submission.props,
            sampleData: submission.sample_data,
        };
        const sampleProblems = (renderInput && this.renderChecker?.sampleProblems(renderInput)) ?? [];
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
            if (this.renderChecker && renderInput) {
                report.render = await this.renderChecker.check({ ...renderInput, bundle: files.view.bundle });
            }
        }

        // Nothing below waits, so it can't be removed after this
        this.mustStillHave(appId, slot);

        // Other problems are only reported: made-up data can look wrong where real data would not
        if (report.render?.status === "broken") {
            const view = [
                ...(report.render.problems ?? []),
                "The view was opened with made-up data and was unusable, so this update was not accepted. If it needs particular values to show anything, supply them in sample_data.",
            ];
            return refuse({ view }, report);
        }
        if (files.view && report.render) {
            this.checkedViews.set(appId, { bundle: files.view.bundle, status: report.render.status });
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
                environments: environmentIds(environmentsToSave(environments)),
                viewCheck: files.view && this.viewCheckOf(record, files.view.bundle),
                submittedBy: by,
            });
            response.update = update.status;
            response.revision_id = update.revision.id;
        }

        return this.applyProps(appId, by, submission.props, response);
    }

    /**
     * Builds an app again from its own source, if it can't run or be decided on because a source
     * changed, or because the record of what the user allowed is lost. It then waits for them. If its
     * code no longer fits, only an agent can help.
     */
    renew(appId: string): Promise<void> {
        const slot = this.gate.getApp(appId)?.slot;
        return this.turns.run(appId, async () => {
            try {
                const version = this.gate.versionToRenew(appId);
                if (!version) {
                    return;
                }

                const { manifest, sources, viewCheck, submittedBy } = version;
                const parentId = this.gate.getApp(appId)?.active?.id ?? null;
                const environments = resolveEnvironments(manifest, this.gate.registry);
                const { files, unfinished } = await this.buildParts(environments, sources, {});
                const problems = Object.values(unfinished).flat();
                if (problems.length > 0) {
                    throw new Error(problems.join("; "));
                }
                this.mustStillHave(appId, slot);
                // Refused if a source changed meanwhile. That change has already queued the next try
                this.gate.submitUpdate(appId, {
                    parentId,
                    manifest,
                    files,
                    environments: environmentIds(environmentsToSave(environments)),
                    viewCheck,
                    submittedBy,
                });
            } catch (err) {
                if (this.gate.getApp(appId)?.slot !== slot) {
                    // Removed, so there is nothing left to prepare
                    return;
                }
                const reason = err instanceof Error ? err.message : String(err);
                console.error(`wyco daemon could not prepare "${appId}" to be allowed again: ${reason}`);
            }
        });
    }

    /** Builds what was sent, and what was sent earlier for the other parts of the app. */
    private async buildParts(
        environments: Resolved,
        saved: Sources,
        submitted: Sources,
    ): Promise<BuiltParts> {
        const parts: BuiltParts = { files: {}, diagnostics: {}, unfinished: {}, warnings: [] };

        for (const name of COMPONENT_NAMES) {
            const isSubmitted = submitted[name] !== undefined;
            const environment = environments[name];
            if (!environment) {
                if (isSubmitted) {
                    parts.diagnostics[name] = [`Manifest declares no ${name} component`];
                }
                continue;
            }

            const source = submitted[name] ?? saved[name];
            if (source === undefined) {
                parts.unfinished[name] = ["No source submitted yet"];
                continue;
            }

            const res = await buildComponent(environment, source);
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
        by: Requester,
        props: Submission["props"],
        response: Record<string, unknown>,
    ): SubmissionAnswer {
        if (!props || typeof props !== "object" || Array.isArray(props)) {
            return { status: 200, response };
        }

        const result = this.gate.updateAppProps({ appId, props, by });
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
