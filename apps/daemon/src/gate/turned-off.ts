/**
 * What the user turned off of a unit. Only the lines of a manifest that are marked as `optional` can be
 * turned off, and its code then finds `undefined` in their place.
 */
import type { UnitManifest } from "@wyco/core";
import type { RunnableRevision } from "../units/slots.js";
import type { RecordedUnit } from "./access.js";
import { ApprovalError } from "./approvals.js";

/** A manifest without some of what it uses. */
export function withoutUses(manifest: UnitManifest, ids: readonly string[]): UnitManifest {
    const uses = Object.entries(manifest.uses).filter(([id]) => !ids.includes(id));
    return { ...manifest, uses: Object.fromEntries(uses) };
}

/** A unit without some of what it may use. */
export function withoutAccess({ manifest, access }: RecordedUnit, ids: readonly string[]): RecordedUnit {
    const capabilities = access.capabilities.filter(({ id }) => !ids.includes(id));
    return { manifest: withoutUses(manifest, ids), access: { ...access, capabilities } };
}

/** A version with exactly these turned off, whatever was off before. */
export function turnOff(revision: RunnableRevision, ids: readonly string[]): RunnableRevision {
    return { ...revision, ...withoutAccess(revision.submitted, ids) };
}

/** What is off in a version, by ID. */
export function turnedOffIn({ manifest, submitted }: RunnableRevision): string[] {
    return Object.keys(submitted.manifest.uses).filter((id) => !Object.hasOwn(manifest.uses, id));
}

/** What stays off when an update takes the place of a version: whatever it can still do without. */
export function staysOff(turnedOff: readonly string[], { uses }: UnitManifest): string[] {
    return turnedOff.filter((id) => Object.hasOwn(uses, id) && uses[id].optional);
}

/** Throws if the user can't turn off one of these, because the unit needs it or doesn't use it. */
export function refuseNeeded({ submitted: { manifest } }: RunnableRevision, ids: readonly string[]): void {
    const needed = ids.filter((id) => staysOff([id], manifest).length === 0);
    if (needed.length > 0) {
        throw new ApprovalError("CONFLICT", `Only what the app can do without can be turned off, and not ${needed.join(", ")}`);
    }
}
