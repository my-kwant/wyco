import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { UnitManifestSchema, type AsksWhen, type CapabilityDescriptor, type CapabilityLabel, type ConfirmationMode, type Grant, type Requester, type UnitManifest } from "@wyco/core";
import type { ReportedPress } from "@wyco/core/shell";
import { of } from "rxjs";
import {
    CapabilityRegistry,
    DeviceChoices,
    DeviceControl,
    environmentId,
    environmentToSave,
    parseWycoYaml,
    resolveEnvironment,
    type Attempt,
    type CapabilityInvoker,
    type DescribedEnvironment,
    type Device,
    type SubmissionAnswer,
    type SubmissionQueue,
    type SubmitUpdateResult,
    type UnitRunner,
    type WycoGate,
} from "../dist/exports.js";

/** The configuration of the made-up NAS, and the folder to start it in. */
export const NAS_FOLDER = path.join(import.meta.dirname, "mock-nas");
export const NAS = parseWycoYaml(fs.readFileSync(path.join(NAS_FOLDER, "wyco.yaml"), "utf8"));

export type Units = Record<string, UnitManifest>;
/** What a unit may use, by ID. The tier is "full" where none is given. */
export type Uses = Record<string, Partial<Grant>>;

export const TEXT = { type: "object", properties: { text: { type: "string" } }, additionalProperties: false };

const withTiers = (uses: Uses) =>
    Object.fromEntries(Object.entries(uses).map(([id, grant]) => [id, { tier: "full", ...grant }]));

export function view(uses: Uses = {}, over: Partial<UnitManifest> = {}): UnitManifest {
    return UnitManifestSchema.parse({ purpose: "Show it", runs: "screen", uses: withTiers(uses), ...over });
}

/** A program that others can use. */
export function program(uses: Uses = {}, over: Partial<UnitManifest> = {}): UnitManifest {
    return UnitManifestSchema.parse({
        purpose: "Watch it",
        runs: "background",
        uses: withTiers(uses),
        output: { shape: "stream", schema: TEXT },
        ...over,
    });
}

/** Plans units and submits stand-in code for them, for tests that never open or run them. */
export function submit(gate: WycoGate, units: Units, source = "// stub"): Record<string, SubmitUpdateResult> {
    gate.planUnits({ units });
    return submitPlanned(gate, Object.keys(units), source);
}

export function submitPlanned(
    gate: WycoGate,
    unitIds: string[],
    source = "// stub",
): Record<string, SubmitUpdateResult> {
    const drafts = unitIds.map((id) => [id, gate.getUnit(id)!.draft] as const);
    const manifests = new Map(unitIds.map((id) => [id, gate.getUnit(id)!.latest.manifest]));
    const { environments } = gate.unitSet(manifests);
    const proposals = unitIds.map((id) => {
        const manifest = manifests.get(id)!;
        const parentId = gate.getUnit(id)!.active?.id ?? null;
        const environment = environmentId(environmentToSave(environments.get(id)!));
        return [id, { parentId, manifest, code: { source, bundle: source }, environment }] as const;
    });
    const results = Object.fromEntries(gate.submitUpdates(new Map(proposals)));
    drafts.forEach(([id, draft]) => draft && gate.endDraft(id, draft));
    return results;
}

/** Sends the code of planned units and submits them together, like an agent that has nothing to correct. */
export async function sendCode(
    queue: SubmissionQueue,
    by: Requester,
    units: Record<string, Attempt>,
): Promise<SubmissionAnswer> {
    for (const [id, attempt] of Object.entries(units)) {
        await queue.tryOut(id, attempt);
    }
    return queue.submit(by, Object.keys(units));
}

/** The same with requests. `post` is one by an agent. */
export async function postCode<T>(
    post: (route: string, body: object) => T | Promise<T>,
    units: Record<string, object>,
    more: object = {},
): Promise<T> {
    for (const [id, attempt] of Object.entries(units)) {
        await post(`/units/${id}/try`, attempt);
    }
    return post("/units/submit", { unit_ids: Object.keys(units), ...more });
}

/** The same, and the user allows whatever waits for them. */
export function install(gate: WycoGate, units: Units, source?: string): Record<string, SubmitUpdateResult> {
    const results = submit(gate, units, source);
    for (const id of Object.keys(units)) {
        if (gate.getUnit(id)!.waiting) {
            gate.approveUnit(id);
        }
    }
    return results;
}

/** Stands in for what runs units in the background. No program that others read runs, unless `read` says so. */
export const runner = (run: UnitRunner["run"], read: UnitRunner["read"] = () => of(null)): UnitRunner => ({ run, read });

/** What the shell says about a press, by default one that has just happened. */
export const pressed = (number?: number, msAgo = 0): ReportedPress | undefined =>
    number === undefined ? undefined : { number, ms_ago: msAgo };

/** A page of the shell, with the connection over which it hears everything. `get` is a request by the shell. */
export async function openPage(get: (route: string) => Response | Promise<Response>, id = "page") {
    const reader = (await get(`/events/sse?page=${id}`)).body!.getReader();
    let heard = "";
    return {
        id,
        /** Waits for something, and returns all that the page heard until then. */
        hears: async (wanted: RegExp): Promise<string> => {
            while (!wanted.test(heard)) {
                const { value, done } = await reader.read();
                assert.ok(!done, `The connection ended without ${wanted}`);
                heard += new TextDecoder().decode(value);
            }
            return heard;
        },
        isCut: async (): Promise<boolean> => {
            while (!(await reader.read()).done) {
                // Whatever still comes
            }
            return true;
        },
        close: () => reader.cancel(),
    };
}

/** What a unit may use, as it would be worked out for a plan now. */
export function environmentOf(manifest: UnitManifest, registry = new CapabilityRegistry()): DescribedEnvironment {
    return resolveEnvironment(manifest, registry.get);
}

/** What each call of a unit would ask, by capability ID. */
export function asksOf(manifest: UnitManifest, registry: CapabilityRegistry): Record<string, ConfirmationMode> {
    return Object.fromEntries(environmentOf(manifest, registry).capabilities.map(({ id, asks }) => [id, asks.mode]));
}

/** Connects an action that does nothing, apart from telling `onCall`. */
export function offerAction(
    gate: WycoGate,
    id: string,
    asks_when: AsksWhen,
    { labels = [], onCall = () => {} }: { labels?: CapabilityLabel[]; onCall?: (input: unknown) => void } = {},
): void {
    gate.registry.register(
        {
            id,
            server_id: id.split(".")[0]!,
            description: id,
            shape: "action",
            asks_when,
            labels,
            input_schema: { type: "object" },
            output_schema: { type: "null" },
            tiers: { full: { reduce: "full" } },
            tier_order: ["full"],
            attested: true,
        },
        async (input) => onCall(input),
    );
}

export interface LightOptions {
    device?: Partial<Device>;
    choices?: DeviceChoices;
}

/** Connects a made-up light as `lighting`. It is white at first, and says what became of it. */
export function connectLight(gate: WycoGate, { device = {}, choices = gate.deviceChoices }: LightOptions = {}) {
    let color = "white";
    const log: string[] = [];
    const control = new DeviceControl(
        "lighting",
        {
            name: "the light",
            save: async () => {
                log.push(`save ${color}`);
                return color;
            },
            restore: async (saved) => {
                color = saved as string;
                log.push(`restore ${color}`);
            },
            ...device,
        },
        choices,
    );
    const tool = (name: string, over: Partial<CapabilityDescriptor>, invoker: CapabilityInvoker) => {
        const descriptor: CapabilityDescriptor = {
            id: `lighting.${name}`,
            server_id: "lighting",
            description: `The ${name}`,
            shape: "action",
            labels: [],
            asks_when: "tainted",
            input_schema: { type: "object", properties: { to: { type: "string" } }, required: ["to"] },
            output_schema: { type: "null" },
            tiers: { full: { reduce: "full" } },
            tier_order: ["full"],
            attested: true,
            ...over,
        };
        return { descriptor, declared: descriptor, invoker, device: control };
    };
    gate.registry.connect("lighting", [
        tool("color", {}, async (input) => {
            color = (input as { to: string }).to;
        }),
        tool(
            "state",
            {
                shape: "request",
                asks_when: undefined,
                input_schema: { type: "object", properties: {} },
                output_schema: { type: "string" },
            },
            async () => color,
        ),
    ]);
    return { control, log, color: () => color };
}
