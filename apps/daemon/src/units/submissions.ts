import type { Requester } from "@wyco/core";
import { unitTitle } from "@wyco/core/shell";
import { environmentId, environmentToSave, type DescribedEnvironment } from "../gate/environments.js";
import type { Draft, SubmitUpdateResult, UnitRecord, UnitVersion, WycoGate } from "../gate/gate.js";
import { staysOff } from "../gate/turned-off.js";
import { UnitError, type UnitSet } from "../gate/unit-set.js";
import type { RenderChecker, RenderReport, TrialInput, TrialReport } from "../preview/render-check.js";
import { buildUnit } from "./code.js";
import { applyEdits } from "./edits.js";
import { RevisionError, type RevisionProposal } from "./revisions.js";
import { TurnQueue } from "./turns.js";

type ViewCheck = NonNullable<RevisionProposal["viewCheck"]>;

/** What an agent sends to try a unit. All of it is kept in the draft, so it only has to send what changes. */
export interface Attempt extends Pick<Draft, "source" | "input" | "sample_data"> {
    /** In place of `source`: only what changes in the latest code. */
    edits?: string;
    /** What to click on in a view, one after the other, by its label. */
    clicks?: string[];
    /** Optional parts to open a view without, by ID, as if the user had turned them off. */
    without?: string[];
    screenshot?: boolean;
    /** When to look at a view, in seconds of its own time. */
    watch?: number[];
    /** When values arrive in a view that is watched. Not kept: it says what to look at, and not how the view opens. */
    timeline?: TrialInput["timeline"];
}

export interface TryAnswer {
    ok: boolean;
    /** Why it can't be submitted as it is. */
    diagnostics?: string[];
    warnings?: string[];
    /** What a view shows, and what each click did. With made-up data only. */
    view?: TrialReport;
    /** The drafts that the user would get together with this one. Missing if this unit has no draft. */
    drafts?: string[];
    /** Those of them that have no code yet. */
    without_code?: string[];
}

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
        /** Units that use the submitted ones, and were built again to fit them. */
        rebuilt?: string[];
    };
}

/** A draft with code. */
type FinishedDraft = Readonly<Draft> & { source: string };

const namesOf = (unitIds: readonly string[]) => unitIds.map((id) => `"${id}"`).join(" and ");

const UNUSABLE =
    "The view was opened with made-up data and was unusable. If it needs particular values to show anything, supply them in sample_data.";

const NOT_OPTIONAL =
    "The user can turn off what is optional, and the view has to be of use after that. Show something in its place, or leave out the mark.";

interface Built {
    set: UnitSet;
    /** Those to be updated, with those that use them and could not go on otherwise. */
    versions: Map<string, UnitVersion & { bundle: string }>;
    /** Why a unit does not build. Then there is nothing to propose. */
    diagnostics: Record<string, string[]>;
    warnings: Map<string, string[]>;
}

/** Builds and checks the drafts of agents. Those that are submitted become updates once all of them work. */
export class SubmissionQueue {
    /** One at a time: units use each other, so each is built against the ones before it. */
    private readonly turns = new TurnQueue();

    constructor(
        private readonly gate: WycoGate,
        /** Opens views with made-up data. Without one, views are not checked. */
        private readonly renderChecker?: RenderChecker,
    ) {}

    /** Keeps what an agent sends in the draft, and says what comes of it. The user isn't asked about anything. */
    tryOut(unitId: string, attempt: Attempt): Promise<TryAnswer> {
        const slots = this.slotsOf([unitId]);
        return this.turns.run("", async () => {
            this.mustStillHave(slots);
            const problems = this.keepInDraft(unitId, attempt);
            const answer = problems.length > 0 ? { ok: false, diagnostics: problems } : await this.check(unitId, attempt);
            this.mustStillHave(slots);

            const drafts = this.gate.draftsWith(unitId);
            const withoutCode = drafts.filter((id) => this.gate.getUnit(id)!.latest.source === undefined);
            return {
                ...answer,
                ...(drafts.length > 0 ? { drafts } : {}),
                ...(withoutCode.length > 0 ? { without_code: withoutCode } : {}),
            };
        });
    }

    /** Turns the drafts of units into updates, all of them or none. */
    submit(by: Requester, unitIds: readonly string[]): Promise<SubmissionAnswer> {
        const slots = this.slotsOf(unitIds);
        return this.turns.run("", () => this.submitNow(by, slots));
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

    /** Returns why it can't be kept. Without code and without a draft, the agent only looks at what there is. */
    private keepInDraft(unitId: string, { source, edits, input, sample_data: sampleData }: Attempt): string[] {
        const { draft, latest } = this.gate.getUnit(unitId)!;
        if (source !== undefined && edits !== undefined) {
            return ["Give either source or edits, not both."];
        }
        if (latest.source === undefined && source === undefined) {
            return [
                edits === undefined
                    ? "It has no code yet. Give it as source."
                    : "It has no code yet that edits could change. Give all of it as source.",
            ];
        }

        const edited = edits === undefined ? null : applyEdits(latest.source!, edits);
        if (edited && "problems" in edited) {
            return edited.problems;
        }
        const code = edited?.source ?? source;
        if (draft || code !== undefined) {
            this.gate.changeDraft(unitId, {
                ...(code === undefined ? {} : { source: code }),
                ...(input ? { input } : {}),
                ...(sampleData ? { sample_data: sampleData } : {}),
            });
        }
        return [];
    }

    /** Builds the latest code of a unit. If that is a view, also uses it with made-up data. */
    private async check(unitId: string, attempt: Attempt): Promise<TryAnswer> {
        const { clicks, without = [], screenshot, watch, timeline, ...sent } = attempt;
        const { draft, latest } = this.gate.getUnit(unitId)!;
        let environment: DescribedEnvironment;
        try {
            environment = this.gate.draftedEnvironment(unitId);
        } catch (err) {
            if (err instanceof UnitError) {
                return { ok: false, diagnostics: [err.reason] };
            }
            throw err;
        }

        // Never the input that the unit has, which can come from the user
        const { input, sample_data: sampleData } = draft ?? sent;
        const built = await buildUnit(environment, latest.source!);
        const isView = environment.runs === "screen";
        const made = { input, sampleData, watch, timeline };
        const problems = isView ? (this.renderChecker?.problemsWith(environment, made) ?? []) : [];
        const needed = without.filter((id) => staysOff([id], latest.manifest).length === 0);
        problems.push(...needed.map((id) => `without: "${id}" isn't marked as optional in the plan of this unit`));
        const diagnostics = [...built.diagnostics, ...problems];
        if (!built.code || diagnostics.length > 0) {
            return { ok: false, diagnostics };
        }

        const warnings = built.warnings?.length ? { warnings: built.warnings } : {};
        if (!isView || !this.renderChecker) {
            return { ok: true, ...warnings };
        }
        const { look } = latest.manifest;
        const opened = { environment, bundle: built.code, title: unitTitle(unitId), look, input, sampleData };
        const view = await this.renderChecker.tryOut({ ...opened, clicks, without, screenshot, watch, timeline });
        if (view.status === "broken") {
            return { ok: false, diagnostics: [...(view.problems ?? []), UNUSABLE], ...warnings, view };
        }
        // What an agent looks at without a part says nothing about the others
        const missing = without.length > 0 ? [] : await this.renderChecker.problemsWithoutOptional(opened, view);
        return missing.length > 0
            ? { ok: false, diagnostics: [...missing, NOT_OPTIONAL], ...warnings, view }
            : { ok: true, ...warnings, view };
    }

    private async submitNow(by: Requester, slots: ReturnType<SubmissionQueue["slotsOf"]>): Promise<SubmissionAnswer> {
        this.mustStillHave(slots);
        const unitIds = [...slots.keys()];
        const answers: Record<string, UnitAnswer> = {};
        const refuse = (diagnostics: Record<string, string[]>): SubmissionAnswer => {
            return { status: 400, response: { ok: false, diagnostics, units: answers } };
        };

        const missing = this.whatIsMissing(unitIds);
        if (Object.keys(missing).length > 0) {
            return refuse(missing);
        }
        const drafts = this.finishedDrafts(unitIds);
        const submitted = new Map(
            [...drafts].map(([id, { manifest, source }]) => [id, { manifest, source, submittedBy: by }]),
        );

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
            return refuse(this.withAdvice({ [err.unitId]: [err.reason] }, unitIds));
        }

        const { versions, diagnostics, warnings } = built;
        if (Object.keys(diagnostics).length > 0) {
            return refuse(this.withAdvice(diagnostics, unitIds));
        }
        for (const id of drafts.keys()) {
            const found = warnings.get(id) ?? [];
            answers[id] = found.length > 0 ? { warnings: found } : {};
        }
        const unusable = await this.openViews(built, drafts, answers);
        if (Object.keys(unusable).length > 0) {
            return refuse(unusable);
        }

        // Nothing below waits, so none can be removed after this
        this.mustStillHave(slots);
        for (const [id, { status, revision }] of this.propose(built, parents)) {
            if (answers[id]) {
                Object.assign(answers[id], { update: status, revision_id: revision.id });
            }
        }
        for (const [id, draft] of drafts) {
            this.gate.endDraft(id, draft);
            if (draft.input) {
                Object.assign(answers[id], this.applyInput(id, by, draft.input));
            }
        }
        // For the others there was nothing new to submit
        for (const id of unitIds.filter((unitId) => !drafts.has(unitId))) {
            answers[id] = { update: this.gate.getUnit(id)!.slot.proposed ? "awaiting_approval" : "active" };
        }

        const isWaiting = Object.values(answers).some(({ request_id: requestId }) => requestId !== undefined);
        const rebuilt = [...versions.keys()].filter((id) => !drafts.has(id));
        return {
            status: isWaiting ? 202 : 200,
            response: { ok: true, units: answers, ...(rebuilt.length > 0 ? { rebuilt } : {}) },
        };
    }

    private finishedDrafts(unitIds: readonly string[]): Map<string, FinishedDraft> {
        const drafts = new Map<string, FinishedDraft>();
        for (const id of unitIds) {
            const { draft } = this.gate.getUnit(id)!;
            if (draft?.source !== undefined) {
                drafts.set(id, draft as FinishedDraft);
            }
        }
        return drafts;
    }

    /** What an agent still has to do before these units can be submitted. */
    private whatIsMissing(unitIds: readonly string[]): Record<string, string[]> {
        const missing: Record<string, string[]> = {};
        for (const id of unitIds) {
            const unsubmitted = this.draftsLeftOut(id, unitIds).filter((used) => {
                const { slot, active } = this.gate.getUnit(used)!;
                return !slot.proposed && !active;
            });
            if (this.gate.getUnit(id)!.latest.source === undefined) {
                missing[id] = ["It has no code yet. Send it with wyco.try_unit."];
            } else if (unsubmitted.length > 0) {
                missing[id] = [`It uses ${namesOf(unsubmitted)}, which the user doesn't have yet. Submit them together.`];
            }
        }
        return missing;
    }

    /** What a unit uses that the agent has changed, and doesn't submit with it. */
    private draftsLeftOut(unitId: string, unitIds: readonly string[]): string[] {
        const { uses } = this.gate.getUnit(unitId)!.latest.manifest;
        return Object.keys(uses).filter((used) => !unitIds.includes(used) && this.gate.getUnit(used)?.draft);
    }

    /** An agent tried each unit with the drafts of the others, so it has to hear why one doesn't build now. */
    private withAdvice(diagnostics: Record<string, string[]>, unitIds: readonly string[]): Record<string, string[]> {
        return Object.fromEntries(
            Object.entries(diagnostics).map(([id, problems]) => {
                if (!unitIds.includes(id)) {
                    const advice = "It uses what you changed, and no longer fits. Change it too, and submit both together.";
                    return [id, [advice, ...problems]];
                }
                const leftOut = this.draftsLeftOut(id, unitIds);
                const advice = `You have changed ${namesOf(leftOut)} too, which it uses. Submit them together.`;
                return [id, leftOut.length > 0 ? [advice, ...problems] : problems];
            }),
        );
    }

    /** Opens the submitted views with made-up data. Returns why some of them are of no use. */
    private async openViews(
        { set, versions }: Built,
        drafts: ReadonlyMap<string, FinishedDraft>,
        answers: Record<string, UnitAnswer>,
    ): Promise<Record<string, string[]>> {
        const unusable: Record<string, string[]> = {};
        for (const [id, { input, sample_data: sampleData }] of drafts) {
            const environment = set.environments.get(id)!;
            if (environment.runs !== "screen") {
                continue;
            }
            const version = versions.get(id)!;
            version.viewCheck = "not_checked";
            if (!this.renderChecker) {
                continue;
            }

            const problems = this.renderChecker.problemsWith(environment, { input, sampleData });
            if (problems.length > 0) {
                unusable[id] = problems;
                continue;
            }
            const { look } = version.manifest;
            const opened = { environment, bundle: version.bundle, title: unitTitle(id), look, input, sampleData };
            const render = await this.renderChecker.check(opened);
            answers[id].render = render;
            const missing = await this.renderChecker.problemsWithoutOptional(opened, render);
            if (render.status === "broken") {
                unusable[id] = [...(render.problems ?? []), UNUSABLE];
            } else if (missing.length > 0) {
                unusable[id] = [...missing, NOT_OPTIONAL];
            } else {
                // Other problems are only reported: made-up data can look wrong where real data would not
                version.viewCheck = render.status;
            }
        }
        return unusable;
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
