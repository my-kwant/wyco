import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { ViewPresses } from "../src/viewPresses.ts";

/** A view whose page reports what the user does, and a clock. */
function setup() {
    let now = 1000;
    let hear = (_: { data: object }) => {};
    const port = { addEventListener: (_: string, listener: typeof hear) => (hear = listener) };
    const presses = new ViewPresses(port as unknown as MessagePort, () => now);
    return {
        presses,
        report: (type: string, late = 0) => hear({ data: { type, late } }),
        pass: (ms: number) => (now += ms),
    };
}

describe("What the user presses in a view", () => {
    it("counts for 5 seconds, by mouse, touch or keyboard", () => {
        const { presses, report, pass } = setup();
        assert.equal(presses.recent(), undefined);
        for (const type of ["pointerdown", "pointerup", "keydown"]) {
            report(type);
            pass(4999);
            assert.notEqual(presses.recent(), undefined, type);
            pass(1);
            assert.equal(presses.recent(), undefined, type);
        }
    });

    it("has a number of its own each time, and nothing else counts", () => {
        const { presses, report } = setup();
        report("pointerdown");
        report("focus");
        report("blur");
        assert.equal(presses.recent()?.number, 1);
        report("pointerdown");
        assert.equal(presses.recent()?.number, 2);
    });

    it("counts from when it happened, and not from when a busy view reports it", () => {
        const { presses, report, pass } = setup();
        report("pointerdown", 200);
        pass(300);
        assert.deepEqual(presses.recent(), { number: 1, ms_ago: 500 });
        report("pointerdown", 6000);
        assert.equal(presses.recent(), undefined);
    });

    it("is told a moment later, when the view has done what it is for", () => {
        mock.timers.enable({ apis: ["setTimeout"] });
        const { presses, report } = setup();
        let count = 0;
        presses.afterEach(() => count++);
        report("pointerdown");
        mock.timers.tick(1000);
        assert.equal(count, 0, "a button does nothing before the pointer is up");
        report("pointerup");
        assert.equal(count, 0);
        mock.timers.tick(150);
        assert.equal(count, 1);
        mock.timers.reset();
    });

    it("can be reported a moment after the call that follows it", async () => {
        mock.timers.enable({ apis: ["setTimeout"] });
        const { presses, report } = setup();
        const press = presses.recentOrLate();
        report("keydown");
        mock.timers.tick(50);
        assert.equal((await press)?.number, 1);
        assert.equal((await presses.recentOrLate())?.number, 1);
        mock.timers.reset();
    });
});
