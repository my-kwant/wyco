import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, it } from "node:test";
import type { CapabilityDescriptor } from "@wyco/core";
import { firstValueFrom, from, lastValueFrom, Observable, of, Subject, toArray } from "rxjs";
import {
    CapabilityRegistry,
    generateComponentEnvironment,
    McpServerManager,
    WycoGate,
    type CapabilityInvoker,
} from "../../dist/exports.js";
import { environmentOf, submitStub } from "../helpers.ts";

type Kind = Pick<CapabilityDescriptor, "shape" | "effect">;

const READ: Kind = { shape: "request", effect: "none" };
const WATCH: Kind = { shape: "stream", effect: "none" };
const ACT: Kind = { shape: "request", effect: "mutating" };
const FIRE: Kind = { shape: "fire", effect: "mutating" };

function setup(kind: Kind, invoker: CapabilityInvoker) {
    const gate = new WycoGate();
    gate.registry.register(
        {
            id: "t.call",
            server_id: "t",
            description: "",
            ...kind,
            labels: [],
            input_schema: { type: "object", properties: {} },
            output_schema: { type: "string" },
            tiers: { full: { reduce: "full" } },
            tier_order: ["full"],
            attested: true,
        },
        invoker,
    );
    const { manifest } = gate.planApp({
        id: "app_calls",
        name: "Calls",
        version: "1.0.0",
        purpose: "Test calls",
        capabilities: [{ id: "t.call", tier: "full", used_by: ["view"] }],
        components: { view: {} },
    });
    submitStub(gate, "app_calls");
    gate.approveApp("app_calls");

    const sessionId = gate.openSession("app_calls", "view").id;
    const params = { sessionId, capabilityId: "t.call", input: {} };
    const start = () => {
        const call = gate.callAsApp(params);
        assert.ok(call.status === "ok");
        return call.signal$;
    };
    return { gate, manifest, params, start };
}

describe("calls of every shape", () => {
    it("gives signals, whatever the shape", async () => {
        const valuesOf = async (kind: Kind, invoker: CapabilityInvoker) => {
            const signals = await lastValueFrom(setup(kind, invoker).start().pipe(toArray()));
            assert.ok(signals.every(({ sources }) => sources[0].capability_id === "t.call"));
            return signals.map(({ value }) => value);
        };

        assert.deepEqual(await valuesOf(READ, async () => "a"), ["a"]);
        assert.deepEqual(await valuesOf(WATCH, () => of("a", "b")), ["a", "b"]);
        assert.deepEqual(await valuesOf(ACT, async () => "done"), ["done"]);
        assert.deepEqual(await valuesOf(FIRE, async () => "ignored"), [null]);
    });

    it("stops a read when nobody waits for it", async () => {
        let stopped = 0;
        const never$ = new Observable(() => () => stopped++);
        const { gate, params, start } = setup(READ, () => never$);

        start().subscribe().unsubscribe();
        assert.equal(stopped, 1);

        const leaving = new AbortController();
        const waiting = gate.invokeAsApp({ ...params, left: leaving.signal });
        leaving.abort();
        assert.equal((await waiting).code, "CANCELLED");
        assert.equal(stopped, 2);
    });

    it("runs an action once, and to its end", async () => {
        for (const kind of [ACT, FIRE]) {
            let started = 0;
            let stopped = 0;
            const result$ = new Subject<string>();
            const action$ = new Observable((subscriber) => {
                started++;
                subscriber.add(result$.subscribe(subscriber));
                return () => stopped++;
            });
            const signal$ = setup(kind, () => action$).start();

            signal$.subscribe().unsubscribe();
            signal$.subscribe().unsubscribe();
            assert.deepEqual([started, stopped], [1, 0]);

            result$.next("done");
            result$.complete();
            await firstValueFrom(signal$);
            assert.deepEqual([started, stopped], [1, 1]);
        }
    });

    it("gives views a promise for an action, and an observable for the rest", () => {
        const signatureOf = (kind: Kind) => {
            const { gate, manifest } = setup(kind, async () => "x");
            const { dts } = generateComponentEnvironment(environmentOf(manifest, "view", gate.registry));
            return /function call\(.*\): (.*);/.exec(dts)?.[1];
        };

        assert.equal(signatureOf(READ), "Observable<string>");
        assert.equal(signatureOf(WATCH), "Observable<string>");
        assert.equal(signatureOf(ACT), "Promise<string>");
        assert.equal(signatureOf(FIRE), "Promise<void>");
    });

    it("checks input by the JSON Schema version that its source uses", async () => {
        const check = async (version: string | undefined, schema: object, input: object) => {
            const { gate, params } = setup(READ, async () => "a");
            const { descriptor } = gate.registry.get("t.call")!;
            const input_schema = { ...(version ? { $schema: version } : {}), type: "object", ...schema };
            gate.registry.register({ ...descriptor, input_schema }, async () => "a");
            const { status, code } = await gate.invokeAsApp({ ...params, input });
            return code ?? status;
        };

        const text = { properties: { q: { type: "string" } } };
        const versions = [
            undefined,
            "http://json-schema.org/draft-07/schema#",
            "https://json-schema.org/draft/2019-09/schema",
            "https://json-schema.org/draft/2020-12/schema",
            "https://json-schema.org/draft/2020-12/schema#",
        ];
        for (const version of versions) {
            assert.equal(await check(version, text, { q: "a" }), "ok", version);
            assert.equal(await check(version, text, { q: 1 }), "INVALID_INPUT", version);
        }

        // Only this version knows the word
        const pair = { properties: { pair: { type: "array", prefixItems: [{ type: "string" }] } } };
        assert.equal(await check(versions[3], pair, { pair: [1] }), "INVALID_INPUT");
    });

    it("tells a source which call was cancelled", { timeout: 10_000 }, async () => {
        // Answers `cancelled` with the calls it was told to cancel, and nothing else
        const server = `
            const cancelled = [];
            require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
                const m = JSON.parse(l);
                if (m.method === "notifications/cancelled") cancelled.push(m.params.requestId);
                if (!m.id || m.params.name === "slow") return;
                const tools = [{ name: "slow" }, { name: "cancelled" }];
                const result = m.method === "tools/call" ? { structuredContent: cancelled } : { tools };
                console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
            });`;
        const registry = new CapabilityRegistry();
        registry.loadConfig({ servers: { s: { command: ["node", "-e", server] } } });
        const manager = new McpServerManager();
        try {
            await manager.connectAll(registry);
            const call = (name: string) => from(registry.get(`s.${name}`)!.invoker!({}));

            const slow = call("slow").subscribe();
            await sleep(50);
            assert.deepEqual(await firstValueFrom(call("cancelled")), []);
            slow.unsubscribe();
            const cancelled = await firstValueFrom(call("cancelled"));
            assert.equal((cancelled as number[]).length, 1);
        } finally {
            await manager.shutdown();
        }
    });
});
