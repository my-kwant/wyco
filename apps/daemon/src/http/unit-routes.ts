import { AskReasonSchema, strictestAsksWhen, type AskReason } from "@wyco/core";
import { confirmationMode } from "@wyco/core/shell";
import type { Context } from "hono";
import { z } from "zod";
import { isChange, type RecordedUnit, type UnitCall } from "../gate/access.js";
import type { CapabilityUse } from "../gate/environments.js";
import type { Review, UnitRecord } from "../gate/gate.js";
import { turnedOffIn } from "../gate/turned-off.js";
import { inWords } from "../problems.js";
import { codeInUse } from "../units/code.js";
import type { RunnableRevision, WaitingUpdate } from "../units/slots.js";
import { callStatus } from "./answers.js";
import { requesterOf } from "./auth.js";
import { newRoutes, type DaemonRoutes, type RouteContext } from "./context.js";

const UnaskedSchema = z.array(AskReasonSchema);

/** IDs of what a unit uses. */
const UsedSchema = z.array(z.string());

/** What the user turned off, by unit ID. */
const ReviewSchema = z.object({ turned_off: z.record(UsedSchema).optional() });

/** Says what the user was looking at when they decided. */
const DisplayedSchema = z.object({ digest: z.string() });

/** By unit ID, what they turned off and what they don't want to be asked about. */
const ApprovedSchema = DisplayedSchema.merge(ReviewSchema).extend({ unasked: z.record(UnaskedSchema).optional() });

/** By unit ID, what they don't want. */
const DeclinedSchema = DisplayedSchema.extend({ unwanted: z.record(UsedSchema).optional() });

/** Says which unit the user was looking at: another one may have the ID by now. */
const ShownUnitSchema = z.object({ installation_id: z.string().nullable() });
const QuestionsSchema = ShownUnitSchema.extend({ unasked: UnaskedSchema });
const PartsSchema = ShownUnitSchema.extend({ turned_off: UsedSchema });

const InputSchema = z.record(z.unknown());

const MAX_CLICKS = 10;
/** Each can come with a picture. */
const MAX_MOMENTS = 6;
/** How long a view can be watched, in seconds of its own time. */
const MAX_WATCHED = 600;

const TimelineSchema = z.record(
    z.array(
        z
            .object({
                at: z.number().min(0).max(MAX_WATCHED),
                value: z.unknown(),
                every: z.number().min(0.1).optional(),
            })
            .strict(),
    ),
);

const AttemptSchema = z.object({
    source: z.string().optional(),
    edits: z.string().optional(),
    input: InputSchema.optional(),
    sample_data: z.record(z.unknown()).optional(),
    clicks: z.array(z.string()).max(MAX_CLICKS).optional(),
    without: UsedSchema.optional(),
    screenshot: z.boolean().optional(),
    watch: z.array(z.number().positive().max(MAX_WATCHED)).max(MAX_MOMENTS).optional(),
    timeline: TimelineSchema.optional(),
});

/** `session_id` is what the agent calls itself. */
const SubmissionSchema = z.object({ unit_ids: z.array(z.string()).min(1), session_id: z.unknown() });

const OpenSchema = z.object({ input: InputSchema.optional(), session_id: z.unknown() });

/** `session_id` is what the agent calls itself. */
const SwitchSchema = z.object({
    on: z.boolean(),
    purpose: z.string().default(""),
    session_id: z.string().min(1).default("agent"),
});

/** Tells the agent whose turn it is when a unit has never been approved. */
function whyNotApproved(record: UnitRecord): { status: string; message: string } {
    if (record.waiting) {
        return {
            status: "awaiting_approval",
            message: "The user has to approve the unit in the Trusted Shell before it can open",
        };
    }
    if (record.declined) {
        return {
            status: "declined",
            message: "The user declined this unit. Ask them what they would like changed",
        };
    }
    return {
        status: "unfinished",
        message: "It is only a draft. Submit it, together with every new unit that it uses. The user can approve it after that",
    };
}

/** Tells the agent why a unit that the user approved is not running, and whose turn it is. */
function whyPaused({ slot, waiting }: UnitRecord): { status: string; message: string } {
    const next = waiting
        ? "The user has been asked whether it may go on"
        : "Submit an update that fits what it can use now";
    return {
        status: "paused",
        message: `The unit is paused, because something it uses changed: ${slot.pausedBy.join("; ")}. ${next}`,
    };
}

/**
 * What the shell shows of all that a unit uses, as it is enforced. The wording is in the catalogue. A unit
 * that runs for a call does what it does for its caller, so that is part of what the caller gets. `starts` is
 * what can change in the programs that it may start.
 */
function shownAccess(
    { manifest }: RecordedUnit,
    calls: readonly UnitCall[],
    starts: ReadonlyMap<string, readonly CapabilityUse[]>,
    unasked: readonly AskReason[],
) {
    const used = calls.filter(({ through, use }) => use.id === through);
    return used.map(({ use: { id, shape, tier, start, shows, output_schema } }) => {
        const made = calls.filter(({ through }) => through === id);
        const changes = starts.get(id) ?? [];
        const labels = [...new Set(made.flatMap(({ use }) => use.labels))];
        const acting = [...made.map(({ use }) => use).filter((use) => use.id === id || isChange(use)), ...changes];
        const asksWhen = acting.map((use) => use.asks_when).reduce(strictestAsksWhen, undefined);
        const reasons = [...new Set(made.flatMap((call) => call.reasons))];
        const asked = reasons.filter((reason) => !unasked.includes(reason));
        const asks = confirmationMode(asked, manifest.uses[id]?.confirm);
        const starting = start === undefined ? {} : { start, changes: changes.map((use) => use.id) };
        return { id, shape, labels, asks_when: asksWhen, tier, ...starting, shows, output_schema, reasons, asks };
    });
}

type CallsOf = (unit: RecordedUnit) => UnitCall[];
type StartsOf = (unit: RecordedUnit) => ReadonlyMap<string, readonly CapabilityUse[]>;

/** What the shell shows of a version: all that it uses, and apart from that what the user turned off. */
function shownVersion(
    revision: RunnableRevision,
    callsOf: CallsOf,
    startsOf: StartsOf,
    unasked: readonly AskReason[],
) {
    const { manifest, submitted } = revision;
    const show = (unit: RecordedUnit) => shownAccess(unit, callsOf(unit), startsOf(unit), unasked);
    const turnedOff = turnedOffIn(revision);
    return {
        manifest,
        access: show(revision),
        /** Each with what it would do if it were on. */
        turned_off:
            turnedOff.length > 0
                ? show(submitted)
                      .filter(({ id }) => turnedOff.includes(id))
                      .map((access) => ({ grant: submitted.manifest.uses[access.id], access }))
                : [],
    };
}

/** Planning, submitting, approving, opening and running units. */
export function unitRoutes({
    gate,
    supervisor,
    programs,
    submissions,
    opened$,
}: RouteContext): DaemonRoutes {
    const routes = newRoutes();
    const notFound = (c: Context, unitId: string) => c.json({ error: `Unit "${unitId}" not found` }, 404);
    const changedSince = (c: Context) =>
        c.json({ error: "The unit changed since you were asked. Close this and look at it again." }, 409);

    /** What the shell shows of an update that waits. Depends on what the user turned off, also in the others. */
    const shownUpdate = (unit: UnitRecord, { revision, reasons }: WaitingUpdate, review: Review) => {
        const unasked = gate.unaskedAfterUpdate(unit, review);
        const callsOf: CallsOf = (version) => gate.callsProposed(version, review.findUnit);
        const startsOf: StartsOf = (version) => gate.startsProposed(version, review.findUnit);
        return {
            ...shownVersion(revision, callsOf, startsOf, unasked),
            /** What the user no longer wants to be asked about. */
            unasked,
            escalation_reasons: reasons,
            approval_digest: review.digest,
        };
    };
    const shownInUse = (unit: UnitRecord, active: RunnableRevision) => {
        const unasked = gate.unaskedOf(unit);
        const callsOf: CallsOf = (version) => gate.callsInUse(version);
        const startsOf: StartsOf = (version) => gate.startsInUse(version);
        return { ...shownVersion(active, callsOf, startsOf, unasked), unasked };
    };

    routes.get("/units", (c) => {
        // Agents scan this to find a unit, then read one in full with GET /units/:id
        if (c.get("role") === "agent") {
            return c.json({ units: gate.listUnitsForAgent() });
        }

        const items = gate.listUnits().map((unit) => {
            const { id, active, waiting, slot } = unit;
            const review = gate.reviewOf(id);
            const inUse = active && shownInUse(unit, active);
            return {
                id,
                /** The history names it too, so that an earlier unit with this ID isn't taken for it. */
                installation_id: gate.installationId(id),
                lifecycle: unit.lifecycle,
                /** The update that waits, or else what is in use. A plan has no access yet. */
                ...{ manifest: gate.shownManifest(unit), access: [], turned_off: [], unasked: [] },
                ...{ escalation_reasons: [], approval_digest: review.digest },
                ...(waiting ? shownUpdate(unit, waiting, review) : inUse),
                /** What is in force now, so the shell can show what an update changes. */
                approved_manifest: inUse?.manifest ?? null,
                approved_access: inUse?.access ?? null,
                approved_turned_off: inUse?.turned_off ?? [],
                approved_unasked: inUse?.unasked ?? [],
                /** What its sources say now that the user never agreed to. It is paused if there is any. */
                paused_by: slot.pausedBy,
                /** What it couldn't do, because wyco has to ask first and can't in a program. */
                blocked: gate.blockedCallsOf(unit),
                /** The units that one decision covers, with this one. Empty while nothing waits. */
                decided_with: [...review.updates.keys()],
                input: unit.input,
                last_update_declined: unit.declined !== null,
                /** What the render check said about the shown view, or null if nothing was recorded. */
                view_check: (waiting?.revision ?? active)?.view_check ?? null,
                /** Changes when the view in use does. Null when there is none. */
                view_key: (active?.manifest.runs === "screen" && slot.current?.key) || null,
                running: supervisor.hasRuns(id),
                /** Or else it runs only for as long as something uses it. */
                switched_on: programs.isSwitchedOn(id),
                /** How many errors its program wrote. Their text is in its status. */
                problems: supervisor.getGatedErrors(id).length,
                updated_at: unit.updatedAt,
            };
        });
        return c.json({ units: items });
    });

    routes.get("/units/:id", (c) => {
        const unitId = c.req.param("id");
        const recall = gate.getUnitForRecall(unitId);
        return recall ? c.json(recall) : notFound(c, unitId);
    });

    routes.post("/units/plan", async (c) => {
        try {
            return c.json({ units: gate.planUnits(await c.req.json()) });
        } catch (err) {
            return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
    });

    routes.post("/units/submit", async (c) => {
        const parsed = SubmissionSchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: inWords(parsed.error) }, 400);
        }
        const { unit_ids: unitIds, session_id: name } = parsed.data;
        const unknown = unitIds.find((id) => !gate.getUnit(id));
        if (unknown !== undefined) {
            return notFound(c, unknown);
        }

        const { status, response } = await submissions.submit(requesterOf(c.get("role"), name), unitIds);
        return c.json(response, status);
    });

    /** Only made-up data is involved, and only the draft changes. */
    routes.post("/units/:id/try", async (c) => {
        const unitId = c.req.param("id");
        if (!gate.getUnit(unitId)) {
            return notFound(c, unitId);
        }
        const parsed = AttemptSchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: inWords(parsed.error) }, 400);
        }
        const answer = await submissions.tryOut(unitId, parsed.data);
        return c.json(answer, answer.ok ? 200 : 400);
    });

    /** What the shell shows once the user turned something off or on in the updates that belong together. */
    routes.post("/units/:id/review", async (c) => {
        const unitId = c.req.param("id");
        if (!gate.getUnit(unitId)) {
            return notFound(c, unitId);
        }
        const parsed = ReviewSchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: inWords(parsed.error) }, 400);
        }
        const review = gate.reviewOf(unitId, parsed.data.turned_off);
        const shown = [...review.updates].map(([id, update]) => [id, shownUpdate(gate.mustGetUnit(id), update, review)]);
        return c.json({ units: Object.fromEntries(shown) });
    });

    /** This and `decline` cover the updates that belong together. */
    routes.post("/units/:id/approve", async (c) => {
        const unitId = c.req.param("id");
        if (!gate.getUnit(unitId)) {
            return notFound(c, unitId);
        }
        const parsed = ApprovedSchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: inWords(parsed.error) }, 400);
        }
        const { digest, unasked, turned_off: turnedOff } = parsed.data;
        return c.json({ decisions: gate.approveUnit(unitId, digest, { unasked, turnedOff }) });
    });

    routes.post("/units/:id/decline", async (c) => {
        const unitId = c.req.param("id");
        if (!gate.getUnit(unitId)) {
            return notFound(c, unitId);
        }
        const parsed = DeclinedSchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: inWords(parsed.error) }, 400);
        }
        const { digest, unwanted } = parsed.data;
        return c.json({ decisions: gate.declineUpdate(unitId, digest, unwanted) });
    });

    /** Not for agents: what a unit may do without asking is for the user alone to say. */
    routes.post("/units/:id/questions", async (c) => {
        const unitId = c.req.param("id");
        if (!gate.getUnit(unitId)) {
            return notFound(c, unitId);
        }
        const parsed = QuestionsSchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: inWords(parsed.error) }, 400);
        }
        const { unasked, installation_id: shown } = parsed.data;
        if (shown !== gate.installationId(unitId)) {
            return changedSince(c);
        }
        gate.setUnasked(unitId, unasked);
        return c.json({ ok: true });
    });

    /** Not for agents: turning a part on again gives the unit more access. */
    routes.post("/units/:id/parts", async (c) => {
        const unitId = c.req.param("id");
        if (!gate.getUnit(unitId)) {
            return notFound(c, unitId);
        }
        const parsed = PartsSchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: inWords(parsed.error) }, 400);
        }
        const { turned_off: turnedOff, installation_id: shown } = parsed.data;
        if (shown !== gate.installationId(unitId)) {
            return changedSince(c);
        }
        gate.setTurnedOff(unitId, turnedOff);
        return c.json({ ok: true });
    });

    /** Not for agents, and without a digest: an agent could keep changing that, and so prevent it. */
    routes.delete("/units/:id", async (c) => {
        const unitId = c.req.param("id");
        if (!gate.getUnit(unitId)) {
            return notFound(c, unitId);
        }
        // What the user was asked about. Another unit may have the ID by now
        const shown = c.req.query("installation_id");
        if (shown !== undefined && shown !== (gate.installationId(unitId) ?? "")) {
            return changedSince(c);
        }

        let filesDeleted: boolean;
        try {
            filesDeleted = gate.removeUnit(unitId);
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            return c.json({ error: `Could not remove "${unitId}": ${reason}` }, 500);
        }

        await programs.switchOff(unitId);
        supervisor.forgetErrorsOf(unitId);
        gate.inbox.forget(unitId);
        return c.json({ ok: true, files_deleted: filesDeleted });
    });

    routes.get("/units/:id/revisions", (c) => {
        const unitId = c.req.param("id");
        return gate.getUnit(unitId) ? c.json({ revisions: gate.listRevisions(unitId) }) : notFound(c, unitId);
    });

    /** For the user to read before they decide on new code. */
    routes.get("/units/:id/waiting-code", (c) => {
        const unitId = c.req.param("id");
        const unit = gate.getUnit(unitId);
        return unit ? c.json({ source: unit.waiting?.revision.code.source ?? null }) : notFound(c, unitId);
    });

    /** Which update gave the unit each thing it can reach. */
    routes.get("/units/:id/access", (c) => {
        const unitId = c.req.param("id");
        return gate.getUnit(unitId) ? c.json({ access: gate.accessOrigins(unitId) }) : notFound(c, unitId);
    });

    routes.post("/units/:id/open", async (c) => {
        const unitId = c.req.param("id");
        const record = gate.getUnit(unitId);
        if (!record) {
            return notFound(c, unitId);
        }
        const parsed = OpenSchema.safeParse(await c.req.json().catch(() => ({})));
        if (!parsed.success) {
            return c.json({ error: inWords(parsed.error) }, 400);
        }
        const { input, session_id: name } = parsed.data;

        const isPaused = record.slot.pausedBy.length > 0;
        if (!record.active || isPaused) {
            const reason = isPaused ? whyPaused(record) : whyNotApproved(record);
            return c.json({ ok: false, unit_id: unitId, lifecycle: record.lifecycle, ...reason }, 403);
        }
        if (record.active.manifest.runs !== "screen") {
            const message = "It runs in the background and has no view. wyco.switch_unit switches it on";
            return c.json({ status: "error", code: "NO_VIEW", message }, 400);
        }

        if (input) {
            const by = requesterOf(c.get("role"), name);
            const result = gate.updateInput({ unitId, input, by, open: true });
            if (result.status !== "ok") {
                return c.json(result, result.status === "error" ? 400 : 202);
            }
        } else {
            opened$.next({ unit_id: unitId, input: record.input });
        }
        return c.json({ ok: true, unit_id: unitId, lifecycle: record.lifecycle, input: record.input });
    });

    routes.get("/units/:id/view-bundle", (c) => {
        const unitId = c.req.param("id");
        const record = gate.getUnit(unitId);
        if (record?.active?.manifest.runs !== "screen") {
            return c.json({ error: `"${unitId}" has no approved view` }, 403);
        }
        const code = codeInUse(record.slot);
        if (!code) {
            return c.json({ error: `"${unitId}" has no approved view` }, 404);
        }
        return c.text(code.bundle, 200, {
            "Content-Type": "text/javascript; charset=utf-8",
            // Compared with `view_key` in GET /units, to see when an open view is out of date
            "X-Wyco-View-Key": code.key,
        });
    });

    /** The user's switch for a unit in the background. */
    routes.post("/units/:id/start", async (c) => {
        try {
            await programs.switchOn(c.req.param("id"));
            return c.json({ ok: true });
        } catch (err) {
            return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
    });

    routes.post("/units/:id/stop", async (c) => {
        await programs.switchOff(c.req.param("id"));
        return c.json({ ok: true });
    });

    /** For agents. Whether the user has to allow it depends on what the program does, and on their choice. */
    routes.post("/units/:id/switch", async (c) => {
        const parsed = SwitchSchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: inWords(parsed.error) }, 400);
        }
        const { on, purpose, session_id: actorId } = parsed.data;
        const result = gate.switching.request({ unitId: c.req.param("id"), on, purpose, actorId });
        return c.json(result, callStatus(result.status, 202));
    });

    routes.get("/units/:id/status", (c) => {
        const unitId = c.req.param("id");
        const record = gate.getUnit(unitId);
        if (!record) {
            return notFound(c, unitId);
        }
        return c.json({
            id: unitId,
            lifecycle: record.lifecycle,
            running: supervisor.hasRuns(unitId),
            notifications: gate.inbox.list(unitId),
            gated_errors: supervisor.getGatedErrors(unitId),
        });
    });

    return routes;
}
