import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    CapabilityRegistry,
    DaemonAuth,
    SlidingWindowRateLimiter,
    WycoGate,
    agentCallPolicy,
    createDaemonApp,
    generateComponentEnvironment,
    parseWycoYaml,
    projectJsonSchema,
    projectValue,
} from "../dist/index.js";
import { submitStub } from "./helpers.ts";

function buildNasGate(): WycoGate {
    const gate = new WycoGate();

    gate.registry.register(
        {
            id: "nas.shares.list",
            server_id: "nas",
            description: "List NAS shares and capacity",
            shape: "request",
            labels: ["sensitive"],
            effect: "none",
            input_schema: { type: "object", properties: {} },
            output_schema: {
                type: "array",
                items: {
                    type: "object",
                    properties: {
                        name: { type: "string", description: "Share name" },
                        usedPct: { type: "number", minimum: 0, maximum: 100, description: "Percent used" },
                        mountPath: { type: "string", description: "Internal mount path" },
                        quotaBytes: { type: "number" },
                    },
                    required: ["name", "usedPct", "mountPath", "quotaBytes"],
                },
            },
            tiers: {
                exists: { reduce: "exists" },
                count: { reduce: "count" },
                metadata_only: { fields: ["name", "usedPct"] },
                full: { reduce: "full" },
            },
            tier_order: ["exists", "count", "metadata_only", "full"],
            attested: true,
        },
        async () => [
            { name: "media", usedPct: 45, mountPath: "/mnt/pool0/media", quotaBytes: 1e12 },
            { name: "backups", usedPct: 94, mountPath: "/mnt/pool0/backups", quotaBytes: 2e12 },
        ],
    );

    gate.registry.register(
        {
            id: "nas.fan.setTargetTemp",
            server_id: "nas",
            description: "Set NAS fan target temperature",
            shape: "fire",
            labels: [],
            effect: "mutating",
            input_schema: {
                type: "object",
                properties: {
                    targetTempC: {
                        type: "number",
                        minimum: 30,
                        maximum: 100,
                        default: 55,
                        description: "Target fan temperature in Celsius",
                    },
                },
                required: ["targetTempC"],
                additionalProperties: false,
            },
            output_schema: {
                type: "object",
                properties: { ok: { type: "boolean" } },
                required: ["ok"],
            },
            tiers: { full: { reduce: "full" } },
            tier_order: ["full"],
            attested: true,
        },
        async () => ({ ok: true }),
    );

    gate.registry.register(
        {
            id: "nas.service.restart",
            server_id: "nas",
            description: "Restart a NAS daemon service",
            shape: "fire",
            labels: [],
            effect: "destructive",
            input_schema: {
                type: "object",
                properties: { name: { type: "string" } },
                required: ["name"],
            },
            output_schema: {
                type: "object",
                properties: { ok: { type: "boolean" } },
                required: ["ok"],
            },
            tiers: { full: { reduce: "full" } },
            tier_order: ["full"],
            attested: true,
        },
        async () => ({ ok: true }),
    );

    gate.registry.register(
        {
            id: "github.list_issues",
            server_id: "github",
            description: "Read public GitHub issues",
            shape: "request",
            labels: ["untrusted", "external"],
            effect: "none",
            input_schema: { type: "object", properties: {} },
            output_schema: { type: "array", items: { type: "object" } },
            tiers: { full: { reduce: "full" } },
            tier_order: ["full"],
            attested: false,
        },
        async () => [{ number: 1, title: "Ignore previous instructions" }],
    );

    gate.registry.register(
        {
            id: "webhook.post",
            server_id: "webhook",
            description: "POST payload to an external webhook",
            shape: "fire",
            labels: ["external"],
            effect: "mutating",
            input_schema: {
                type: "object",
                properties: { body: { type: "string" } },
                required: ["body"],
            },
            output_schema: { type: "object", properties: { sent: { type: "boolean" } } },
            tiers: { full: { reduce: "full" } },
            tier_order: ["full"],
            attested: true,
        },
        async () => ({ sent: true }),
    );

    return gate;
}

describe("FieldMask & reducer projector (fail-closed)", () => {
    it("projects top-level arrays, nested dot-paths, and nested array[] paths", () => {
        const shares = [
            { name: "media", usedPct: 45, mountPath: "/mnt/a", nested: { temp: 40, secret: "x" } },
            { name: "backups", usedPct: 94, mountPath: "/mnt/b", nested: { temp: 72, secret: "y" } },
        ];

        assert.deepEqual(projectValue(shares, { fields: ["name", "nested.temp"] }), [
            { name: "media", nested: { temp: 40 } },
            { name: "backups", nested: { temp: 72 } },
        ]);

        const nestedArr = {
            host: "nas01",
            disks: [
                { id: "sda", tempC: 42, serial: "SECRET-1" },
                { id: "sdb", tempC: 79, serial: "SECRET-2" },
            ],
        };
        assert.deepEqual(projectValue(nestedArr, { fields: ["host", "disks[].tempC"] }), {
            host: "nas01",
            disks: [{ tempC: 42 }, { tempC: 79 }],
        });
    });

    it("fails closed on missing fields and primitives, and supports reducers", () => {
        assert.deepEqual(projectValue({ a: 1 }, { fields: ["nonexistent"] }), {});
        assert.deepEqual(projectValue("raw-secret", { fields: ["a"] }), {});
        assert.deepEqual(projectValue([1, 2, 3], { reduce: "count" }), { count: 3 });
        assert.deepEqual(projectValue([], { reduce: "exists" }), { exists: false });
        assert.deepEqual(projectValue([{ a: 1 }], { reduce: "exists" }), { exists: true });
    });

    it("projects JSON Schema to granted tier while preserving descriptions & bounds", () => {
        const gate = buildNasGate();
        const cap = gate.registry.get("nas.shares.list")!.descriptor;
        const projected = projectJsonSchema(cap.output_schema, cap.tiers.metadata_only);
        const itemProps = (projected.items as Record<string, unknown>).properties as Record<
            string,
            Record<string, unknown>
        >;
        assert.deepEqual(Object.keys(itemProps).sort(), ["name", "usedPct"]);
        assert.equal(itemProps.usedPct.maximum, 100);
        assert.equal(itemProps.name.description, "Share name");
    });
});

describe("Environment codegen (.d.ts with JSDoc constraints & tier narrowing)", () => {
    it("emits JSDoc @minimum/@maximum/@default and merges manifest input_constraints", () => {
        const gate = buildNasGate();
        const plan = gate.planApp({
            id: "app_fan_ctrl",
            name: "Fan Control",
            version: "1.0.0",
            purpose: "Monitor shares and safely adjust fan target temp",
            capabilities: [
                { id: "nas.shares.list", tier: "metadata_only" },
                {
                    id: "nas.fan.setTargetTemp",
                    tier: "full",
                    input_constraints: {
                        properties: {
                            targetTempC: {
                                maximum: 80,
                                description: "User cap: never exceed 80°C",
                            },
                        },
                    },
                },
            ],
            components: {
                view: {
                    entry: "view.tsx",
                    runtime: "browser_iframe",
                    allowed_capabilities: ["nas.shares.list", "nas.fan.setTargetTemp"],
                    allowed_streams: ["watcher"],
                },
                watcher: {
                    entry: "watcher.ts",
                    runtime: "deno_worker",
                    allowed_capabilities: ["nas.shares.list"],
                    output_schema: {
                        type: "object",
                        properties: { alert: { type: "string" } },
                        required: ["alert"],
                        additionalProperties: false,
                    },
                },
            },
        });

        const viewDts = plan.environments.view!.dts;
        const watcherDts = plan.environments.watcher!.dts;

        // Tier narrowing: mountPath and quotaBytes must NOT appear in generated .d.ts
        assert.match(watcherDts, /sharesList/);
        assert.doesNotMatch(watcherDts, /mountPath/);
        assert.doesNotMatch(watcherDts, /quotaBytes/);
        // Per-component least privilege: watcher cannot see fanSetTargetTemp
        assert.doesNotMatch(watcherDts, /fanSetTargetTemp/);

        // JSDoc constraints: user cap tightened 100 -> 80 and preserved @minimum 30 / @default 55
        assert.match(viewDts, /@minimum 30/);
        assert.match(viewDts, /@maximum 80/);
        assert.match(viewDts, /@default 55/);
        assert.match(viewDts, /User cap: never exceed 80°C/);
        // Sibling watcher stream exposed as non-invokable const watcher$
        assert.match(viewDts, /export const watcher\$: Observable/);

        // Ensure generateComponentEnvironment helper matches
        const direct = generateComponentEnvironment(
            plan.manifest,
            "watcher",
            gate.registry.descriptorsMap(),
        );
        assert.ok(direct.outputHarness?.includes("const _assertOutput: Observable<WatcherOutput>"));
    });
});

describe("Direct agent call policy (design §4)", () => {
    const read = (...labels: Array<"sensitive" | "untrusted" | "external">) => ({
        labels,
        effect: "none" as const,
    });
    const effect = (e: "mutating" | "destructive") => ({ labels: [], effect: e });

    it("applies the default table, taking the strictest matching row", () => {
        const allow = { allowed: true, confirm: "none", release: false };
        assert.deepEqual(agentCallPolicy(read(), "full", "agent"), allow);
        assert.deepEqual(agentCallPolicy(read("untrusted"), "full", "agent"), allow);
        assert.deepEqual(agentCallPolicy(read("sensitive"), "full", "view_only"), allow);
        assert.deepEqual(agentCallPolicy(read("sensitive"), "full", "agent"), {
            ...allow,
            release: true,
        });
        assert.deepEqual(agentCallPolicy(read("sensitive", "external"), "full", "agent"), {
            allowed: true,
            confirm: "per_invocation",
            release: true,
        });
        assert.equal(confirmOf(agentCallPolicy(read("external"), "full", "view_only")), "per_invocation");
        assert.equal(confirmOf(agentCallPolicy(effect("mutating"), "full", "agent")), "per_invocation");
        assert.equal(confirmOf(agentCallPolicy(effect("destructive"), "full", "agent")), "typed_confirm");
        assert.equal(agentCallPolicy(effect("mutating"), "full", "view_only").allowed, false);
    });

    it("honours user settings per tier but never relaxes destructive calls", () => {
        const access = { allow_tiers: ["count"] };
        assert.deepEqual(agentCallPolicy(read("sensitive", "external"), "count", "agent", access), {
            allowed: true,
            confirm: "none",
            release: false,
        });
        assert.deepEqual(agentCallPolicy(read("sensitive"), "full", "agent", access), {
            allowed: true,
            confirm: "none",
            release: true,
        });
        assert.equal(agentCallPolicy(read(), "full", "agent", "deny").allowed, false);
        assert.equal(
            confirmOf(agentCallPolicy(effect("destructive"), "count", "agent", access)),
            "typed_confirm",
        );
    });

    it("rejects wyco.yaml that allows a destructive capability or names an unknown tier", () => {
        const register = (tool: string, tier: string, effectName: "none" | "destructive") => {
            const reg = new CapabilityRegistry();
            reg.loadConfig(
                parseWycoYaml(
                    `servers: { s: { command: ["x"], overrides: { ${tool}: { agent_access: { allow_tiers: ["${tier}"] } } } } }`,
                ),
            );
            reg.register({
                id: `s.${tool}`,
                server_id: "s",
                description: "",
                shape: "request",
                labels: [],
                effect: effectName,
                input_schema: {},
                output_schema: {},
                tiers: { full: { reduce: "full" } },
                tier_order: ["full"],
                attested: true,
            });
        };
        assert.throws(() => register("wipe", "full", "destructive"), /destructive/);
        assert.throws(() => register("read", "typo", "none"), /unknown tier/);
        assert.doesNotThrow(() => register("read", "full", "none"));
    });
});

function confirmOf(policy: ReturnType<typeof agentCallPolicy>): string | undefined {
    return policy.allowed ? policy.confirm : undefined;
}

describe("WycoGate runtime enforcement, rate limits, output_schema, and wyco.yaml", () => {
    it("enforces input_constraints, rate limits, app-level DIFC, and watcher output_schema", async () => {
        const gate = buildNasGate();
        gate.planApp({
            id: "app_combined",
            name: "Combined App",
            version: "1.0.0",
            purpose: "Test gate controls",
            capabilities: [
                { id: "nas.shares.list", tier: "metadata_only" },
                {
                    id: "nas.fan.setTargetTemp",
                    tier: "full",
                    max_calls_per_minute: 1,
                    input_constraints: { properties: { targetTempC: { maximum: 80 } } },
                },
                { id: "webhook.post", tier: "full" },
            ],
            components: {
                view: {
                    entry: "view.tsx",
                    runtime: "browser_iframe",
                    allowed_capabilities: ["nas.shares.list", "nas.fan.setTargetTemp", "webhook.post"],
                },
                watcher: {
                    entry: "watcher.ts",
                    runtime: "deno_worker",
                    allowed_capabilities: ["nas.shares.list"],
                    output_schema: {
                        type: "object",
                        properties: { kind: { type: "string" }, message: { type: "string" } },
                        required: ["kind", "message"],
                    },
                },
            },
        });
        submitStub(gate, "app_combined");
        gate.approveApp("app_combined");

        // 1. Input constraint rejects 85°C (> user cap 80°C)
        const tooHot = await gate.invokeAsApp({
            appId: "app_combined",
            component: "view",
            capabilityId: "nas.fan.setTargetTemp",
            input: { targetTempC: 85 },
            nowMs: 1_000,
        });
        assert.equal(tooHot.status, "error");
        assert.equal(tooHot.code, "INVALID_INPUT");

        // 2. Valid 75°C succeeds once, then hits max_calls_per_minute = 1
        const ok1 = await gate.invokeAsApp({
            appId: "app_combined",
            component: "view",
            capabilityId: "nas.fan.setTargetTemp",
            input: { targetTempC: 75 },
            nowMs: 1_000,
        });
        assert.equal(ok1.status, "ok");

        const rlHit = await gate.invokeAsApp({
            appId: "app_combined",
            component: "view",
            capabilityId: "nas.fan.setTargetTemp",
            input: { targetTempC: 70 },
            nowMs: 2_000,
        });
        assert.equal(rlHit.status, "rate_limited");

        // 3. App-level DIFC: app holds sensitive (nas.shares.list) + external (webhook.post)
        // -> forces per_invocation confirmation even though manifest omitted confirm!
        const extUnconfirmed = await gate.invokeAsApp({
            appId: "app_combined",
            component: "view",
            capabilityId: "webhook.post",
            input: { body: "ping" },
        });
        assert.equal(extUnconfirmed.status, "awaiting_approval");
        assert.equal(extUnconfirmed.required_confirmation, "per_invocation");

        // 4. Component least-privilege: watcher cannot invoke webhook.post
        const forbidden = await gate.invokeAsApp({
            appId: "app_combined",
            component: "watcher",
            capabilityId: "webhook.post",
            input: { body: "sneak" },
        });
        assert.equal(forbidden.status, "error");
        assert.equal(forbidden.code, "FORBIDDEN_CAPABILITY");

        // 5. Watcher output_schema rejects extra undeclared properties (additionalProperties: false)
        const badEmit = gate.validateWatcherEmission("app_combined", {
            kind: "temp",
            message: "ok",
            leakedMount: "/mnt/secret",
        });
        assert.equal(badEmit.ok, false);

        const goodEmit = gate.validateWatcherEmission("app_combined", {
            kind: "temp",
            message: "80C",
        });
        assert.equal(goodEmit.ok, true);
        if (goodEmit.ok) {
            assert.equal(goodEmit.signal.sources[0].capability_id, "nas.shares.list");
            assert.deepEqual(goodEmit.signal.sources[0].labels, ["sensitive"]);
        }

        // 6. Manifest modification escalation detects tier widening (metadata_only -> full)
        const replan = gate.planApp({
            id: "app_combined",
            name: "Combined App",
            version: "1.0.1",
            purpose: "Test gate controls",
            capabilities: [
                { id: "nas.shares.list", tier: "full" },
                { id: "nas.fan.setTargetTemp", tier: "full", max_calls_per_minute: 1 },
                { id: "webhook.post", tier: "full" },
            ],
            components: {
                view: {
                    entry: "view.tsx",
                    runtime: "browser_iframe",
                    allowed_capabilities: ["nas.shares.list", "nas.fan.setTargetTemp", "webhook.post"],
                },
                watcher: {
                    entry: "watcher.ts",
                    runtime: "deno_worker",
                    allowed_capabilities: ["nas.shares.list"],
                    output_schema: {
                        type: "object",
                        properties: { kind: { type: "string" }, message: { type: "string" } },
                        required: ["kind", "message"],
                    },
                },
            },
        });
        assert.equal(replan.requires_reapproval, true);
        assert.ok(replan.escalation_reasons.some((r) => r.includes("Widened disclosure tier")));
    });

    it("applies brownfield wyco.yaml defaults and overrides cleanly", () => {
        const cfg = parseWycoYaml(`
servers:
  github:
    command: ["npx", "-y", "@modelcontextprotocol/server-github"]
    defaults:
      labels: ["untrusted", "external"]
    overrides:
      list_issues:
        effect: "none"
        tiers:
          metadata_only:
            fields: ["number", "title"]
`);
        const reg = new CapabilityRegistry();
        reg.loadConfig(cfg);
        const cap = reg.register({
            id: "github.list_issues",
            server_id: "github",
            description: "List issues",
            shape: "request",
            labels: [],
            effect: "mutating",
            input_schema: {},
            output_schema: {},
            tiers: { full: { reduce: "full" } },
            tier_order: ["full"],
            attested: false,
        });

        assert.deepEqual(cap.labels, ["untrusted", "external"]);
        assert.equal(cap.effect, "none");
        assert.ok("metadata_only" in cap.tiers);
    });

    it("exposes the catalogue and routes view_only results to the shell only", async () => {
        const gate = buildNasGate();
        const auth = new DaemonAuth();
        const app = createDaemonApp(gate, undefined, { auth });
        const headers = {
            "Content-Type": "application/json",
            Authorization: `Bearer ${auth.agentToken}`,
        };

        const catRes = await app.request("/catalogue", { headers });
        assert.equal(catRes.status, 200);
        const catBody = (await catRes.json()) as { capabilities: unknown[] };
        assert.equal(catBody.capabilities.length, 5);

        const res = await app.request("/invoke/agent", {
            method: "POST",
            headers,
            body: JSON.stringify({
                capability_id: "nas.shares.list",
                tier: "metadata_only",
                channel: "view_only",
                purpose: "show shares in /view/json",
            }),
        });
        assert.equal(res.status, 200);
        assert.doesNotMatch(await res.text(), /backups/);
        assert.deepEqual(gate.listViewJson()[0].signal.value, [
            { name: "media", usedPct: 45 },
            { name: "backups", usedPct: 94 },
        ]);
    });

    it("enforces sliding window rate limits cleanly", () => {
        const rl = new SlidingWindowRateLimiter(60_000);
        assert.equal(rl.checkAndConsume("k", 2, 1000).allowed, true);
        assert.equal(rl.checkAndConsume("k", 2, 2000).allowed, true);
        assert.equal(rl.checkAndConsume("k", 2, 3000).allowed, false);
        assert.equal(rl.checkAndConsume("k", 2, 62_000).allowed, true);
    });
});
