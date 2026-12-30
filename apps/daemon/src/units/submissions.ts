import type { Requester } from "@wyco/core";
import { environmentId, environmentToSave, type DescribedEnvironment } from "../gate/environments.js";
import type { SubmitUpdateResult, UnitRecord, UnitVersion, WycoGate } from "../gate/gate.js";
import { UnitError, type UnitSet } from "../gate/unit-set.js";
import type { RenderChecker, RenderReport, TrialReport } from "../preview/render-check.js";
import { buildUnit } from "./code.js";
import { applyEdits } from "./edits.js";
import { RevisionError, type RevisionProposal } from "./revisions.js";
import { TurnQueue } from "./turns.js";

type ViewCheck = NonNullable<RevisionProposal["viewCheck"]>;

/**
 * What an agent sends once it has written the code of a unit, or changed it. Without `source` and
 * `edits`, it is the code that was refused last, such as with other sample data.
 */
export interface Submission {
    /** All of the code. */
    source?: string;
    /** Only what changes in the code that the unit has. */
    edits?: string;
    /** What to open a view with. */
    input?: Record<string, unknown>;
    /** Made-up values for the check of a view, by the ID of what it uses. */
    sample_data?: Record<string, unknown>;
}

/** How an agent wants to use its view, to see what that does. */
export interface Trial extends Pick<Submission, "input" | "sample_data"> {
    clicks?: string[];
    screenshot?: boolean;
}

export type TrialAnswer = { ok: false; diagnostics: string[] } | ({ ok: true } & TrialReport);

/** What the agent is told about one unit that it submitted. */
interface UnitAnswer {
    update?: SubmitUpdateResult["status"];
    revision_id?: string;
    warnings?: string[];
    render?: RenderReport;
    input_status?: string;
    input_error?: string;
    request_id?: string;
}

export interface SubmissionAnswer {
    status: 200 | 202 | 400;
    response: {
        ok: boolean;
        units: Record<string, UnitAnswer>;
        /** Why a unit was not accepted. Then none of them was. */
        diagnostics?: Record<string, string[]>;
        /** The refused code is kept, and the next edits go on from it. */
        kept?: true;
        /** Units that use the submitted ones, and were built again to fit them. */
        rebuilt?: string[];
    };
}

interface Built {
    set: UnitSet;
    /** Those to be updated, with those that use them and could not go on otherwise. */
    versions: Map<string, UnitVersion & { bundle: string }>;
    /** Why a unit does not build. Then there is nothing to propose. */
    diagnostics: Record<string, string[]>;
    warnings: Map<string, string[]>;
}

/** Builds and checks what agents submit, and proposes it as updates once all of it works. */
export class SubmissionQueue {
    /** One at a time: units use each other, so each is built against the ones before it. */
    private readonly turns = new TurnQueue();

    constructor(
        private readonly gate: WycoGate,
        /** Opens submitted views with made-up data. Without one, views are not checked. */
        private readonly renderChecker?: RenderChecker,
    ) {}

    submit(by: Requester, submissions: Readonly<Record<string, Submission>>): Promise<SubmissionAnswer> {
        const slots = this.slotsOf(Object.keys(submissions));
        return this.turns.run("", () => this.submitNow(by, submissions, slots));
    }

    private slotsOf(unitIds: Iterable<string>) {
        return new Map([...unitIds].map((id) => [id, this.gate.getUnit(id)?.slot]));
    }

    /** Throws if a unit was removed, also if another one has its ID by now. */
    private mustStillHave(slots: ReadonlyMap<string, UnitRecord["slot"] | undefined>): void {
        for (const [id, slot] of slots) {
            const record = this.gate.getUnit(id);
            if (!record || record.slot !== slot) {
                throw new RevisionError("NOT_FOUND", `The user removed "${id}". Ask them before you plan it again`);
            }
        }
    }

    private codeOf(unitId: string, { source, edits }: Submission): { source: string } | { problems: string[] } {
        if (source !== undefined) {
            return edits === undefined ? { source } : { problems: ["Give either source or edits, not both."] };
        }
        const { refused, source: accepted } = this.gate.getUnit(unitId)!;
        if (edits === undefined) {
            return refused === undefined
                ? { problems: ["Give its source, or edits to the code that it has."] }
                : { source: refused };
        }
        const current = refused ?? accepted;
        return current === undefined
            ? { problems: ["It has no code yet that edits could change. Give all of it as source."] }
            : applyEdits(current, edits);
    }

    private async submitNow(
        by: Requester,
        submissions: Readonly<Record<string, Submission>>,
        slots: ReturnType<SubmissionQueue["slotsOf"]>,
    ): Promise<SubmissionAnswer> {
        this.mustStillHave(slots);
        const submitted = new Map<string, UnitVersion>();
        const unclear: Record<string, string[]> = {};
        for (const [id, submission] of Object.entries(submissions)) {
            const code = this.codeOf(id, submission);
            if ("problems" in code) {
                unclear[id] = code.problems;
            } else {
                submitted.set(id, { manifest: this.gate.getUnit(id)!.plannedManifest, submittedBy: by, ...code });
            }
        }
        if (Object.keys(unclear).length > 0) {
            return { status: 400, response: { ok: false, diagnostics: unclear, units: {} } };
        }

        const answers: Record<string, UnitAnswer> = {};
        const refuse = (diagnostics: Record<string, string[]>): SubmissionAnswer => {
            for (const id of Object.keys(diagnostics).filter((failed) => !submitted.has(failed))) {
                diagnostics[id].unshift("It uses what you changed, and no longer fits. Submit both together.");
            }
            this.mustStillHave(slots);
            for (const [id, { source }] of submitted) {
                this.gate.keepRefused(id, source);
            }
            return { status: 400, response: { ok: false, diagnostics, kept: true, units: answers } };
        };

        // Read before building, as the user may decide on something meanwhile
        const parents = this.parentsOf();
        let built: Built;
        try {
            built = await this.build(submitted, (id) => this.gate.getUnit(id)?.slot.pausedBy.length !== 0);
        } catch (err) {
            if (!(err instanceof UnitError)) {
                throw err;
            }
            // What it uses is not there, or not any more
            return refuse({ [err.unitId]: [err.reason] });
        }

        const { set, versions, diagnostics, warnings } = built;
        const views = Object.entries(submissions).filter(([id]) => set.environments.get(id)?.runs === "screen");
        for (const [id, submission] of views) {
            const problems = this.renderChecker?.sampleProblems(set.environments.get(id)!, submission.sample_data);
            if (problems?.length) {
                diagnostics[id] = [...(diagnostics[id] ?? []), ...problems];
            }
        }
        if (Object.keys(diagnostics).length > 0) {
            return refuse(diagnostics);
        }

        for (const id of Object.keys(submissions)) {
            const found = warnings.get(id) ?? [];
            answers[id] = found.length > 0 ? { warnings: found } : {};
        }
        for (const [id, submission] of views) {
            const version = versions.get(id)!;
            version.viewCheck = "not_checked";
            if (!this.renderChecker) {
                continue;
            }

            const render = await this.renderChecker.check({
                environment: set.environments.get(id)!,
                bundle: version.bundle,
                // Not the saved input: that can come from the user
                input: submission.input,
                sampleData: submission.sample_data,
            });
            answers[id].render = render;
            if (render.status === "broken") {
                diagnostics[id] = [
                    ...(render.problems ?? []),
                    "The view was opened with made-up data and was unusable, so this update was not accepted. If it needs particular values to show anything, supply them in sample_data.",
                ];
            } else {
                // Other problems are only reported: made-up data can look wrong where real data would not
                version.viewCheck = render.status;
            }
        }
        if (Object.keys(diagnostics).length > 0) {
            return refuse(diagnostics);
        }

        // Nothing below waits, so none can be removed after this
        this.mustStillHave(slots);
        for (const [id, { source }] of submitted) {
            this.gate.saveDraft(id, source);
        }
        for (const [id, { status, revision }] of this.propose(built, parents)) {
            if (answers[id]) {
                Object.assign(answers[id], { update: status, revision_id: revision.id });
            }
        }

        let isWaiting = false;
        for (const [id, { input }] of Object.entries(submissions)) {
            if (input) {
                Object.assign(answers[id], this.applyInput(id, by, input));
                isWaiting ||= answers[id].request_id !== undefined;
            }
        }

        const rebuilt = [...versions.keys()].filter((id) => !submitted.has(id));
        return {
            status: isWaiting ? 202 : 200,
            response: { ok: true, units: answers, ...(rebuilt.length > 0 ? { rebuilt } : {}) },
        };
    }

    /** Opens a view with made-up data and clicks on it. It is the code that edits would go on from. */
    tryView(unitId: string, trial: Trial): Promise<TrialAnswer> {
        return this.turns.run("", async () => {
            const refuse = (...diagnostics: string[]): TrialAnswer => ({ ok: false, diagnostics });
            const { plannedManifest: manifest, refused, source = refused } = this.gate.getUnit(unitId)!;
            if (manifest.runs !== "screen") {
                return refuse("It runs in the background and shows nothing.");
            }
            if (source === undefined || !this.renderChecker) {
                return refuse(source === undefined ? "It has no code yet." : "Views can't be opened here.");
            }

            let environment: DescribedEnvironment;
            try {
                environment = this.gate.unitSet(new Map([[unitId, manifest]])).environments.get(unitId)!;
            } catch (err) {
                if (err instanceof UnitError) {
                    return refuse(err.reason);
                }
                throw err;
            }
            const built = await buildUnit(environment, refused ?? source);
            const { sample_data: sampleData, ...use } = trial;
            const problems = [...built.diagnostics, ...this.renderChecker.sampleProblems(environment, sampleData)];
            if (!built.code || problems.length > 0) {
                return refuse(...problems);
            }

            // Never with the saved input, which can come from the user
            const report = await this.renderChecker.tryOut({ environment, bundle: built.code, sampleData, ...use });
            return { ok: true, ...report };
        });
    }

    /** The source was accepted either way, so a problem with the input is reported beside it. */
    private applyInput(unitId: string, by: Requester, input: Record<string, unknown>): UnitAnswer {
        const result = this.gate.updateInput({ unitId, input, by });
        switch (result.status) {
            case "ok":
                return {};
            case "error":
                return { input_status: "error", input_error: result.message };
            case "awaiting_approval":
                return { input_status: "awaiting_approval", request_id: result.request_id };
        }
    }

    /**
     * Builds units again from their own source, if they can't run or be decided on because something
     * they use changed. Each then waits for the user. If its code no longer fits, only an agent can help.
     */
    renewAll(): Promise<void> {
        return this.turns.run("", async () => {
            for (const { id } of this.gate.listUnits()) {
                await this.renew(id);
            }
        });
    }

    private async renew(unitId: string): Promise<void> {
        const slots = this.slotsOf([unitId]);
        try {
            // Not any more, if it was renewed with one before it
            const version = this.gate.getUnit(unitId) && this.gate.versionToRenew(unitId);
            if (!version) {
                return;
            }

            const parents = this.parentsOf();
            const built = await this.build(new Map([[unitId, version]]), () => true);
            const problems = Object.values(built.diagnostics).flat();
            if (problems.length > 0) {
                throw new Error(problems.join("; "));
            }
            this.mustStillHave(slots);
            // Refused if a source changed meanwhile. That change has already queued the next try
            this.propose(built, parents);
        } catch (err) {
            const wasRemoved = this.gate.getUnit(unitId)?.slot !== slots.get(unitId);
            // Something it uses is not available, which the shell already says
            if (wasRemoved || err instanceof UnitError) {
                return;
            }
            const reason = err instanceof Error ? err.message : String(err);
            console.error(`wyco daemon could not prepare "${unitId}" to be allowed again: ${reason}`);
        }
    }

    private parentsOf(): Map<string, string | null> {
        return new Map(this.gate.listUnits().map(({ id, active }) => [id, active?.id ?? null]));
    }

    private propose({ set, versions }: Built, parents: ReadonlyMap<string, string | null>) {
        const proposals = new Map(
            [...versions].map(([id, version]): [string, RevisionProposal] => {
                const { manifest, source, bundle, viewCheck, submittedBy } = version;
                const environment = environmentId(environmentToSave(set.environments.get(id)!));
                const parentId = parents.get(id) ?? null;
                return [id, { parentId, manifest, code: { source, bundle }, environment, viewCheck, submittedBy }];
            }),
        );
        return this.gate.submitUpdates(proposals);
    }

    /**
     * Builds units, together with those that use them and could not go on otherwise. One of these that
     * no longer builds is a problem, unless it can be left out: then it stays as it is, and pauses.
     */
    private async build(
        changed: ReadonlyMap<string, UnitVersion>,
        canLeaveOut: (unitId: string) => boolean,
    ): Promise<Built> {
        const all = new Map(changed);
        const leftOut = new Set<string>();
        /** Whether that is enough to try again. */
        const leaveOut = (unitIds: string[]): boolean => {
            const others = unitIds.filter((id) => !changed.has(id) && canLeaveOut(id));
            for (const id of others) {
                leftOut.add(id);
                all.delete(id);
            }
            return others.length > 0;
        };

        for (;;) {
            let set: UnitSet;
            try {
                set = this.gate.unitSet(new Map([...all].map(([id, { manifest }]) => [id, manifest])));
            } catch (err) {
                if (err instanceof UnitError && leaveOut([err.unitId])) {
                    continue;
                }
                throw err;
            }

            const stopped = [...this.gate.unitsStoppedBy(set)].filter(([id]) => !leftOut.has(id));
            if (stopped.length > 0) {
                stopped.forEach(([id, version]) => all.set(id, version));
                continue;
            }

            const built: Built = { set, versions: new Map(), diagnostics: {}, warnings: new Map() };
            for (const [id, environment] of set.environments) {
                await this.buildOne(built, id, all.get(id)!, environment);
            }
            if (!leaveOut(Object.keys(built.diagnostics))) {
                return built;
            }
        }
    }

    private async buildOne(
        { versions, diagnostics, warnings }: Built,
        unitId: string,
        version: UnitVersion,
        environment: DescribedEnvironment,
    ): Promise<void> {
        const res = await buildUnit(environment, version.source);
        if (res.ok && res.code) {
            versions.set(unitId, { ...version, bundle: res.code });
            warnings.set(unitId, res.warnings ?? []);
            return;
        }
        diagnostics[unitId] = res.diagnostics;
    }
}
