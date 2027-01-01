import type { CapabilityDescriptor, JsonSchema, UnitManifest } from "@wyco/core";
import { DeviceControl, SubmissionQueue, type CapabilityInvoker, type WycoGate } from "@wyco/daemon";
import { BehaviorSubject } from "rxjs";

/** How the light is set. */
export interface Look {
    color: string;
    percent: number;
}

export const WHITE: Look = { color: "#ffffff", percent: 100 };

/** What another app of the user sets the light to. None of the requests asks for it. */
const VIOLET = "#8800ff";
const OTHER_APP = "reading-corner";

const record = (properties: Record<string, JsonSchema>): JsonSchema => ({
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
});
const COLOR = record({ color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$", description: 'Such as "#ff8800"' } });
const PERCENT = record({ percent: { type: "integer", minimum: 1, maximum: 100 } });
const NOTHING = record({});

/** A made-up home: a light that only one app at a time can change, and a computer that builds something. */
export class Home {
    /** Every look that the light had, the latest one last. */
    readonly looks: Look[] = [WHITE];
    readonly processor = new BehaviorSubject({ percent: 37 });
    readonly build = new BehaviorSubject({ running: false });
    private readonly look$ = new BehaviorSubject(WHITE);
    private readonly control: DeviceControl;
    private otherSession: string | null = null;
    private presses = 0;

    constructor(private readonly gate: WycoGate) {
        this.control = new DeviceControl(
            "lighting",
            {
                name: "the light",
                save: async () => this.look,
                restore: async (saved) => this.set(saved as Look),
            },
            gate.deviceChoices,
        );
        this.connect();
    }

    get look(): Look {
        return this.look$.value;
    }

    /** Nobody has it, and nobody waits for it. */
    get isLightFree(): boolean {
        return this.control.status().stack.length === 0;
    }

    /** The user presses something in another app, which then has the light. */
    async otherAppTakesLight(): Promise<void> {
        if (!this.gate.getUnit(OTHER_APP)) {
            const uses = { "lighting.color": { tier: "full" } };
            await this.install(OTHER_APP, { purpose: "Light for reading", runs: "screen", uses }, "export default () => null;");
        }
        const { calls } = this.gate;
        this.otherSession = calls.openSession(OTHER_APP).id;
        const { status } = await calls.invokeAsUnit({
            sessionId: this.otherSession,
            capabilityId: "lighting.color",
            input: { color: VIOLET },
            press: { number: ++this.presses, ms_ago: 0 },
        });
        if (status !== "ok" || this.look.color !== VIOLET) {
            throw new Error(`The other app didn't get the light: ${status}`);
        }
    }

    otherAppCloses(): void {
        this.gate.calls.endSession(this.otherSession!);
    }

    /** Adds an app that the user has had for a while. */
    async install(unitId: string, manifest: Partial<UnitManifest>, source: string): Promise<void> {
        this.gate.planUnits({ units: { [unitId]: manifest } });
        const { response } = await new SubmissionQueue(this.gate).submit({ actor: "agent", actor_id: "earlier" }, { [unitId]: { source } });
        if (!response.ok) {
            throw new Error(`${unitId}: ${JSON.stringify(response)}`);
        }
        this.gate.approveUnit(unitId);
    }

    private set(look: Partial<Look>): void {
        const next = { ...this.look, ...look };
        this.looks.push(next);
        this.look$.next(next);
    }

    private connect(): void {
        const { registry } = this.gate;
        const describe = (id: string, over: Partial<CapabilityDescriptor> & { description: string }): CapabilityDescriptor => ({
            id,
            server_id: id.split(".")[0],
            shape: "stream",
            labels: [],
            effect: "none",
            input_schema: NOTHING,
            output_schema: { type: "null" },
            tiers: { full: { reduce: "full" } },
            tier_order: ["full"],
            attested: true,
            ...over,
        });
        const offer = (descriptor: CapabilityDescriptor, invoker: CapabilityInvoker) => ({
            descriptor,
            declared: { labels: descriptor.labels, effect: descriptor.effect },
            invoker,
            device: this.control,
        });
        const change = (id: string, description: string, input_schema: JsonSchema) =>
            offer(describe(id, { description, shape: "fire", effect: "mutating", input_schema }), async (input) =>
                this.set(input as Partial<Look>),
            );

        registry.connect("lighting", [
            change("lighting.color", "Set the colour of the light", COLOR),
            change("lighting.brightness", "Set how bright the light is", PERCENT),
            offer(
                describe("lighting.state", {
                    description: "How the light is set, now and after every change",
                    output_schema: record({ color: { type: "string" }, percent: { type: "integer" } }),
                }),
                () => this.look$,
            ),
        ]);
        registry.register(
            describe("computer.processor", { description: "How busy the processor is, in percent", output_schema: PERCENT }),
            () => this.processor,
        );
        registry.register(
            describe("builds.status", {
                description: "Whether a build of the user's project is running. Sends it at once, and again when it changes",
                output_schema: record({ running: { type: "boolean" } }),
            }),
            () => this.build,
        );
    }
}
