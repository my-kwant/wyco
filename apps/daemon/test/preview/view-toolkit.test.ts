import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
    DaemonAuth,
    RenderChecker,
    USER,
    WycoGate,
    type RenderReport,
    compileProgram,
    compileView,
    createDaemonApp,
    findBrowser,
    sampleFor,
} from "../../dist/exports.js";
import { environmentOf, postCode, program, view } from "../helpers.ts";

const needsBrowser = { skip: !findBrowser() && "Chrome is not installed", concurrency: 3 };

const ROWS = {
    type: "object",
    properties: {
        rows: {
            type: "array",
            items: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
        },
    },
    required: ["rows"],
};

const checkers: RenderChecker[] = [];
after(() => Promise.all(checkers.map((c) => c.close())));

async function render(source: string, input?: Record<string, unknown>): Promise<RenderReport> {
    const environment = environmentOf(view({}, { input }));
    const built = await compileView(environment, source);
    assert.ok(built.ok && built.code, built.diagnostics.join("\n"));

    const checker = new RenderChecker();
    const report = await checker.check({ environment, bundle: built.code });
    await checker.close();
    return report;
}

const chart = (key: string, css = "") => `
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
const data = [{ t: "Mon", v: 2 }, { t: "Tue", v: 5 }, { t: "Wed", v: 3 }];
export default function View() {
    return (
        <div className="bg-surface p-4 rounded-lg">
            <style>{${JSON.stringify(css)}}</style>
            <h2 className="text-accent">Week</h2>
            <ResponsiveContainer width="100%" height={220}>
                <LineChart data={data}>
                    <CartesianGrid /><XAxis dataKey="t" /><YAxis /><Tooltip />
                    <Line dataKey="${key}" stroke="var(--series-1)" />
                </LineChart>
            </ResponsiveContainer>
        </div>
    );
}`;

describe("M6.7: broken views are reported with a reason", needsBrowser, () => {
    it("reports a view that throws", async () => {
        const r = await render(
            `
export default function V() {
    const a: any = undefined;
    return <p>{a.map(String)}</p>;
}`,
        );
        assert.equal(r.status, "broken");
        assert.match(r.problems!.join(), /reading 'map'/);
    });

    it("reports a blank view", async () => {
        const r = await render(`export default function V() { return null; }`);
        assert.equal(r.status, "broken");
        assert.deepEqual(r.problems, ["Nothing is visible."]);
    });

    it("does not call a view broken while it still shows something", async () => {
        const r = await render(`
import { useEffect } from "react";

export default function V() {
    useEffect(() => {
        void Promise.reject(new Error("one part failed"));
    }, []);
    return <p>The rest works</p>;
}`);
        assert.equal(r.status, "problems");
        assert.match(r.problems!.join(), /one part failed/);
    });

    it("reports a chart that draws no data", async () => {
        const r = await render(chart("missing"));
        assert.equal(r.status, "problems");
        assert.match(r.problems!.join(), /1 chart\(s\) show no data/);
    });

    it("reports a view that never stops", async () => {
        const r = await render(`
import { useEffect } from "react";

export default function V() {
    useEffect(() => {
        while (true) {}
    }, []);
    return <p>x</p>;
}`);
        assert.equal(r.status, "broken");
        assert.match(r.problems!.join(), /stopped responding/);
    });
});

describe("M6.7: input that arrives late", needsBrowser, () => {
    it("passes a view that reads its input", async () => {
        const r = await render(
            `
export default function V(p: Input) {
    const rows = p.rows ?? [];
    return <div><h2>Rows</h2>{rows.map((r) => <p key={r.name}>{r.name}</p>)}</div>;
}`,
            ROWS,
        );
        assert.equal(r.status, "ok", JSON.stringify(r));
        assert.match(r.text!, /^Rows\nName 1\nName 2/);
    });

    it("reports a view that copies them into state", async () => {
        const r = await render(
            `
import { useState } from "react";
export default function V(p: Input) {
    const [rows] = useState(p.rows ?? []);
    return <div><h2>Rows</h2>{rows.map((r) => <p key={r.name}>{r.name}</p>)}</div>;
}`,
            ROWS,
        );
        assert.match(r.problems!.join(), /arrives after the view opens is ignored/);
    });

    it("reports a view that cannot open without them", async () => {
        const r = await render(
            `
export default function V(p: Input) {
    return <div>{p.rows.map((r) => <p key={r.name}>{r.name}</p>)}</div>;
}`,
            ROWS,
        );
        assert.match(r.problems!.join(), /before its input arrives/);
    });
});

describe("M6.7: views follow the shared colours", needsBrowser, () => {
    it("draws a chart and Tailwind classes readable in light and dark", async () => {
        const r = await render(chart("v"));
        assert.equal(r.status, "ok", JSON.stringify(r));
        assert.equal(r.drawn!.lines, 1);
        assert.match(r.text!, /Week[\s\S]*Mon/);
    });

    it("changes both when the shared variables change", async () => {
        const css = ":root{--muted:light-dark(#eee,#333);--accent:light-dark(#eee,#333)}";
        const r = await render(chart("v", css));
        for (const mode of ["light", "dark"]) {
            const found = r.problems!.find((p) => p.includes(`${mode} mode`)) ?? "";
            assert.match(found, /"Week"/, "Tailwind heading");
            assert.match(found, /"Mon"/, "chart axis");
        }
    });
});

describe("Views are checked at the size of a tile", needsBrowser, () => {
    const three = `{[1, 2, 3].map((n) => <div className="card" key={n}>Card {n}</div>)}`;

    it("reports columns that wait for a wider window", async () => {
        const r = await render(`export default function V() {
    return <div>
        <div className="grid grid-cols-1 sm:grid-cols-3">${three}</div>
        <div className="flex flex-col md:flex-row">${three}</div>
        <style>{".own{display:grid} @media (min-width: 700px){.own{grid-template-columns:1fr 1fr}}"}</style>
        <div className="own">${three}</div>
    </div>;
}`);
        assert.equal(r.status, "problems", JSON.stringify(r));
        assert.equal(r.problems!.length, 1);
        assert.match(r.problems![0], /"grid grid-cols-1 sm:grid-cols-3" \(640px\)/);
        assert.match(r.problems![0], /"flex flex-col md:flex-row" \(768px\)/);
        assert.match(r.problems![0], /"own" \(700px\)/);
    });

    it("accepts columns that follow the width, and ones that would not fit", async () => {
        const r = await render(`export default function V() {
    return <div>
        <div className="grid">${three}</div>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,400px),1fr))] max-sm:gap-2">${three}</div>
        <div className="grid grid-cols-2 md:grid-cols-3">${three}</div>
        <div className="flex flex-col xl:grid xl:grid-cols-4">${three}<div className="card">Card 4</div></div>
        <div className="flex flex-col md:flex-row"><p>One child</p></div>
        <div className="grid grid-cols-1 dark:sm:gap-4 hover:md:grid-cols-3">${three}</div>
    </div>;
}`);
        assert.equal(r.status, "ok", JSON.stringify(r));
    });

    it("says at which widths a view scrolls sideways", async () => {
        const wide = (px: number) =>
            render(`export default function V() { return <div style={{ width: ${px} }}>Wide</div>; }`);
        const [small, medium, large] = await Promise.all([wide(300), wide(500), wide(700)]);

        assert.deepEqual(small.problems, ["The view scrolls sideways in a tile 280px wide."]);
        assert.deepEqual(medium.problems, ["The view scrolls sideways in a tile 396px or 280px wide."]);
        assert.deepEqual(large.problems, ["The view scrolls sideways in a tile 636px or 396px or 280px wide."]);
    });
});

describe("Text over other text is reported", needsBrowser, () => {
    it("reports it in drawings and in the page, at the widths where it happens", async () => {
        const dial = await render(`export default function V() {
    return <svg viewBox="0 0 160 60" width="100%">
        <text x="80" y="40" textAnchor="middle" fontSize="19">79.0°C</text>
        <text x="112" y="38" textAnchor="middle" fontSize="10">100</text>
    </svg>;
}`);
        assert.deepEqual(dial.problems, [
            'Text is drawn over other text in a tile 636px or 396px or 280px wide: "100" and "79.0°C". ' +
                "Give each its own place, with room for the longest value.",
        ]);

        const row = await render(`export default function V() {
    return <div style={{ position: "relative", height: 40 }}>
        <span style={{ position: "absolute", left: 0, whiteSpace: "nowrap" }}>A name that is rather long</span>
        <span style={{ position: "absolute", right: 0, whiteSpace: "nowrap" }}>1,234,567.89 USD</span>
    </div>;
}`);
        assert.equal(row.problems?.length, 1, JSON.stringify(row));
        assert.match(row.problems![0], /in a tile 280px wide/);
    });

    it("accepts text that only shares its box, or is meant to be there", async () => {
        const r = await render(`import type { CSSProperties } from "react";
import { XAxis, LineChart, Line } from "recharts";
const at = (left: number, top: number, more: CSSProperties = {}): CSSProperties => ({ position: "absolute", left, top, whiteSpace: "nowrap", ...more });
export default function V() {
    return <div style={{ position: "relative", height: 460 }}>
        <div style={at(0, 0)}>Glitch</div><div style={at(4, 0)}>Glitch</div>
        <div style={at(0, 40)}>Under an open menu</div>
        <div style={at(20, 36, { background: "var(--surface)", padding: 6 })}>Menu</div>
        <div style={at(0, 80)}>In front</div><div style={at(0, 80, { opacity: 0.1 })}>Watermark</div>
        <div style={at(0, 120)}>Seen</div><div style={at(0, 120)} className="sr-only">For screen readers</div>
        <div style={at(0, 160)}>Shown</div><div style={at(0, 160, { visibility: "hidden" })}>Hidden</div>
        <div style={at(0, 200, { width: 60, overflow: "hidden" })}>Cut off after a while</div>
        <div style={at(64, 200)}>Beside it</div>
        <div style={at(0, 240, { lineHeight: 1 })}><small>CPU</small><div className="big" style={{ lineHeight: 1 }}>68%</div></div>
        <div style={at(0, 290)}>
            <LineChart width={120} height={160} data={["January", "February", "March", "April"].map((m, i) => ({ m, i }))}>
                <XAxis dataKey="m" angle={-60} interval={0} textAnchor="end" height={70} /><Line dataKey="i" />
            </LineChart>
        </div>
    </div>;
}`);
        assert.equal(r.status, "ok", JSON.stringify(r));
        assert.match(r.text!, /Watermark/);
    });
});

describe("M6.7: compiling views", () => {
    it("reports classes with no effect, and only those", async () => {
        const res = await compileView(
            environmentOf(view()),
            `export default function V() {
    const kind = "slate-900";
    const on = kind.length > 3;
    return <div className={\`card flex text-\${kind} \${on ? "text-good" : "bg-slate-800"}\`}>
        <p className="muted hover:underline dark:text-white" title="bg-red-500">x</p>
    </div>;
}`,
        );
        const names = res.warnings!.map((w) => /^Class "([^"]+)"/.exec(w)![1]);
        assert.deepEqual(names.sort(), ["bg-slate-800", "dark:text-white"]);
        assert.match(res.code!, /\.text-good\s*\{\s*color:\s*var\(--good\)/);
    });

    it("accepts views that expect their input to arrive late, and rejects other input", async () => {
        const compile = (declaration: string) =>
            compileView(
                environmentOf(view({}, { input: ROWS })),
                `import { memo } from "react"; void memo;\n${declaration}`,
            );

        for (const accepted of [
            `export default function V(p: Input) { return <p>{p.rows.length}</p>; }`,
            `export default function V(p?: Input) { return <p>{p?.rows.length}</p>; }`,
            `export default function V({ rows = [] }: Partial<Input> = {}) { return <p>{rows.length}</p>; }`,
            `export default memo((p: Input) => <p>{p.rows.length}</p>);`,
            `export default function V() { return "x"; }`,
        ]) {
            const res = await compile(accepted);
            assert.ok(res.ok, `${accepted}\n${res.diagnostics.join("\n")}`);
        }

        for (const rejected of [
            `export default function V(p: { rows: number[] }) { return <p>{p.rows.length}</p>; }`,
            `export default function V(p: { other: string }) { return <p>{p.other}</p>; }`,
            `export default 5;`,
        ]) {
            assert.equal((await compile(rejected)).ok, false, rejected);
        }
    });

    it("bundles Recharts only into views that use it", async () => {
        const plain = await compileView(environmentOf(view()), `export default () => <p>x</p>;`);
        const withChart = await compileView(environmentOf(view()), chart("v"));
        assert.ok(plain.code!.length < 600_000, `${plain.code!.length}`);
        assert.ok(withChart.code!.length > plain.code!.length + 200_000);
    });

    it("keeps Recharts out of programs", async () => {
        const res = await compileProgram(
            environmentOf(program()),
            `import { LineChart } from "recharts"; import { of } from "rxjs"; void LineChart; export default () => of({});`,
        );
        assert.equal(res.ok, false);
        assert.match(res.diagnostics.join(), /recharts/);
    });
});

describe("M6.7: no real data", () => {
    const SECRET = "REAL_VALUE_71c3";

    function setup(checker: RenderChecker) {
        checkers.push(checker);

        const gate = new WycoGate();
        let calls = 0;
        for (const [id, shape] of [["t.read", "request"], ["t.feed", "stream"]] as const) {
            gate.registry.register(
                {
                    id,
                    server_id: "t",
                    description: id,
                    shape,
                    labels: ["sensitive"],
                    input_schema: { type: "object", properties: {} },
                    output_schema: {
                        type: "object",
                        properties: { title: { type: "string" }, hidden: { type: "string" } },
                        required: ["title", "hidden"],
                    },
                    tiers: { basic: { fields: ["title"] }, full: { reduce: "full" } },
                    tier_order: ["basic", "full"],
                    attested: true,
                },
                async () => {
                    calls++;
                    return { title: SECRET, hidden: SECRET };
                },
            );
        }

        const auth = new DaemonAuth();
        const app = createDaemonApp(gate, undefined, { auth, renderChecker: checker });

        const post = async (route: string, body: object, token = auth.agentToken) => {
            const res = await app.request(route, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
                body: JSON.stringify(body),
            });
            return { status: res.status, body: (await res.json()) as Record<string, any> };
        };

        /** Sends the code of the view and submits it. */
        const send = (source: string, more: object = {}) => postCode(post, { board: { source, ...more } });

        return { post, send, gate, calls: () => calls };
    }

    const plan = { units: { board: view({ "t.read": { tier: "basic" }, "t.feed": { tier: "basic" } }, { input: ROWS }) } };
    const source = `
import { useEffect, useState } from "react";
import { feed, read } from "@wyco/t";
export default function V(p: Input) {
    const [a, setA] = useState("");
    const [b, setB] = useState("");

    useEffect(() => {
        const reading = read({}).subscribe((r) => setA(JSON.stringify(r)));
        const feeding = feed({}).subscribe((r) => setB(r.title));
        return () => {
            reading.unsubscribe();
            feeding.unsubscribe();
        };
    }, []);

    const rows = p.rows ?? [];
    return <div><p>{a}</p><p>{b}</p>{rows.map((r) => <p key={r.name}>{r.name}</p>)}</div>;
}`;

    it("checks a submitted view without calling a source or using saved input", needsBrowser, async () => {
        const { post, send, gate, calls } = setup(new RenderChecker());
        assert.equal((await post("/units/plan", plan)).status, 200);

        const saved = gate.updateInput({ unitId: "board", input: { rows: [{ name: SECRET }] }, by: USER });
        assert.equal(saved.status, "ok");

        const { body } = await send(source);
        assert.equal(body.units.board.render.status, "ok", JSON.stringify(body));
        assert.deepEqual(body.units.board.render.called.sort(), ["t.feed", "t.read"]);
        // Only the fields of the granted tier are made up
        assert.match(body.units.board.render.text, /^\{"title":"Title 1"\}\nTitle 4\nName 1/);
        assert.equal(calls(), 0);
        assert.ok(!JSON.stringify(body).includes(SECRET));
    });

    it("uses the agent's sample data, and rejects samples that don't fit", needsBrowser, async () => {
        const { post, send, calls } = setup(new RenderChecker());
        await post("/units/plan", plan);
        const good = await send(source, {
            sample_data: { "t.read": { title: "Mine" }, "t.feed": [{ title: "First" }, { title: "Last" }] },
        });
        assert.match(good.body.units.board.render.text, /^\{"title":"Mine"\}\nLast/);

        // A single value for a stream can only mean that it sends just that
        const single = await send(source, { sample_data: { "t.feed": { title: "Only" } } });
        assert.match(single.body.units.board.render.text, /\nOnly/);

        const bad = await send(source, {
            sample_data: { "t.read": { title: 5 }, "t.feed": { title: 6 }, "t.other": 1 },
        });
        assert.equal(bad.status, 400);
        assert.equal(bad.body.diagnostics.board.length, 3);
        assert.equal((await post("/units/board/try", { source, sample_data: "x" })).status, 400);
        assert.equal(calls(), 0);
    });

    it("says not_checked, never ok, without a working browser", async () => {
        for (const [browser, reason] of [
            [null, /No Chrome/],
            ["/nonexistent/chrome", /did not start/],
            [process.execPath, /did not start/],
        ] as const) {
            const { post, send } = setup(new RenderChecker(() => browser));
            await post("/units/plan", plan);

            const { body } = await send(source);
            assert.equal(body.ok, true);
            assert.equal(body.units.board.render.status, "not_checked");
            assert.match(body.units.board.render.reason, reason);
        }
    });

    it("does not blame the view when the computer is too busy", needsBrowser, async (t) => {
        // The view never finishes, and the browser that opens the plain view starts too late
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-slow-"));
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
        const slow = path.join(dir, "chrome");
        fs.writeFileSync(
            slow,
            `#!/bin/sh\n[ -e "${dir}/used" ] && sleep 4\ntouch "${dir}/used"\nexec "${findBrowser()}" "$@"\n`,
            { mode: 0o755 },
        );

        const { post, gate } = setup(new RenderChecker(() => slow));
        await post("/units/plan", { units: { board: view() } });
        // The browser is slow only the second time, so the code isn't tried before
        gate.changeDraft("board", { source: `export default function V() { for (;;) {} return <p>x</p>; }` });
        const { status, body } = await post("/units/submit", { unit_ids: ["board"] });
        assert.equal(status, 200, JSON.stringify(body));
        assert.equal(body.units.board.render.status, "not_checked");
        assert.match(body.units.board.render.reason, /too busy/);
    });

    it("starts a new browser when the last one has died", needsBrowser, async () => {
        const checker = new RenderChecker();
        const { post, send } = setup(checker);
        await post("/units/plan", plan);

        for (let i = 0; i < 2; i++) {
            const { body } = await send(source);
            assert.equal(body.units.board.render.status, "ok", JSON.stringify(body.units.board.render));

            const { browser } = checker as unknown as { browser: Promise<{ kill(): Promise<void> }> };
            await (await browser).kill();
        }
    });

    it("lets nothing out of the view", needsBrowser, async () => {
        const hits: string[] = [];
        const server = http.createServer((req, res) => {
            hits.push(req.url ?? "");
            res.end();
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

        const trying = (code: string) =>
            render(`
import { useEffect } from "react";

export default function V() {
    useEffect(() => {
        const w = window as any;
        ${code}
    }, []);
    return <p>hello</p>;
}`);

        try {
            const sent = await trying(`
        w["fet" + "ch"]("${url}/fetch").catch(() => {});
        new Image().src = "${url}/image";
        try { new w["Web" + "Socket"]("${url.replace("http", "ws")}/socket"); } catch {}`);
            assert.equal(sent.text, "hello", JSON.stringify(sent));

            const left = await trying(`location.href = "${url}/navigate";`);
            assert.equal(left.status, "broken");
            assert.match(left.problems!.join(), /tried to open another page/);

            assert.deepEqual(hits, []);
        } finally {
            server.close();
        }
    });
});

describe("M6.7: made-up values", () => {
    it("fit their schema and vary", () => {
        const schema = {
            type: "object",
            properties: {
                pct: { type: "number", minimum: 0, maximum: 100 },
                kind: { enum: ["a", "b"] },
                when: { type: "string", format: "date-time" },
                note: { type: ["string", "null"], maxLength: 4 },
                fixed: { const: 7 },
            },
        };
        const [a, b] = [0, 1].map((n) => sampleFor(schema, n) as Record<string, any>);
        assert.notDeepEqual(a, b);
        assert.ok(a.pct >= 0 && a.pct <= 100 && a.fixed === 7 && a.note.length <= 4);
        assert.ok(!Number.isNaN(Date.parse(a.when)));
    });
});
