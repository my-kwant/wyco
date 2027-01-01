import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runsPerCall } from "@wyco/core/shell";
import { WycoGate } from "../../dist/exports.js";
import { connectLight, TEXT } from "../helpers.ts";

const LIGHT = { "lighting.color": {} };
const STREAM = { shape: "stream", schema: TEXT };

describe("What an agent plans", () => {
    const gate = new WycoGate();
    connectLight(gate);
    const plan = (manifest: object) => gate.planUnits({ units: { mode: { purpose: "Test", ...manifest } } }).mode!.manifest;

    it("may say that there is no input and no output", () => {
        const nothing = [null, {}, { type: "object", properties: {} }, { type: "object", properties: {}, additionalProperties: false, required: [] }];
        for (const input of nothing) {
            const mode = plan({ runs: "background", uses: LIGHT, input, output: STREAM });
            assert.equal(mode.input, undefined, JSON.stringify(input));
            assert.ok(!runsPerCall(mode));
        }
        const { input, output } = plan({ runs: "screen", uses: LIGHT, input: null, output: {} });
        assert.deepEqual([input, output], [undefined, undefined]);
    });

    it("keeps an input that has something in it", () => {
        for (const input of [TEXT, { type: "object" }, { type: "object", additionalProperties: { type: "string" } }, { type: "object", minProperties: 1 }]) {
            assert.deepEqual(plan({ runs: "background", uses: LIGHT, input, output: STREAM }).input, input);
        }
    });

    it("is refused with one line for each thing that is wrong", () => {
        assert.throws(() => plan({ runs: "window", uses: LIGHT, output: { shape: "stream" } }), ({ message }: Error) => {
            assert.match(message, /^mode: runs: .*'screen' \| 'background'/);
            assert.match(message, /\noutput > schema: Required$/);
            return true;
        });
        assert.throws(() => plan({ runs: "screen", uses: LIGHT, lifecycle: "run" }), /mode: .*'lifecycle'/);
    });

    it("is refused in words if it isn't a plan at all", () => {
        assert.throws(() => gate.planUnits({ units: [] }), { message: "units: Expected object, received array" });

        const units = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`no name ${i}`, {}]));
        assert.throws(() => gate.planUnits({ units }), ({ message }: Error) => message.split("\n").length === 11);
    });

    it("hears where something belongs that is a level too deep", () => {
        const uses = { "lighting.color": { tier: "full", "lighting.state": { tier: "full" } } };
        assert.throws(() => plan({ runs: "screen", uses }), /uses > lighting\.color: lighting\.state is inside of it, but belongs next to it/);
    });
});
