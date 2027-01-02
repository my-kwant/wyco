import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { LookSchema, UnitManifestSchema } from "../dist/index.js";
import { RESERVED, contrast, stylesOf } from "../dist/look.js";
import { viewDocument } from "../dist/view.js";

const BRASS = { background: "#1c120b", text: "#f3dfc1", line: "#6b4a2b", accent: "#e0a458" };
const PAPER = { background: "#f8f1e4", text: "#2b1d10", line: "#d3c2a5", accent: "#8a4b12" };

function problemWith(look: object): string {
    const parsed = LookSchema.safeParse(look);
    return parsed.success ? "" : parsed.error.issues.map(({ path, message }) => `${path.join(".")} ${message}`).join("\n");
}

describe("The look of a view", () => {
    it("keeps one set of colors in both modes, with native controls that fit", () => {
        const { scheme, variables } = stylesOf({ colors: BRASS })!;
        assert.equal(scheme, "dark");
        assert.equal(variables.bg, BRASS.background);
        assert.equal(stylesOf({ colors: PAPER })!.scheme, "light");
    });

    it("follows the user's setting with two", () => {
        const { scheme, variables } = stylesOf({ colors: PAPER, dark_colors: BRASS })!;
        assert.equal(scheme, "light dark");
        assert.equal(variables.bg, "light-dark(#f8f1e4,#1c120b)");
        assert.match(problemWith({ colors: BRASS, dark_colors: PAPER }), /^dark_colors .*give only colors/);
        assert.match(problemWith({ dark_colors: BRASS }), /^colors is missing/);
    });

    it("makes up the other colors so that they can be read", () => {
        // The last one is only just allowed
        for (const colors of [BRASS, PAPER, { ...PAPER, background: "#ffffff", text: "#767676" }]) {
            assert.equal(problemWith({ colors }), "");
            const { variables } = stylesOf({ colors })!;
            assert.ok(contrast(variables["accent-ink"], variables.accent) >= 4.5);
            assert.ok(contrast(variables.muted, variables.bg) >= 4.5, variables.muted);
        }
    });

    it("refuses what is hard to read, and anything but a color", () => {
        assert.match(problemWith({ colors: { ...BRASS, text: "#3a2a1a" } }), /^colors\.text .*hard to read/);
        for (const background of ["red", "#fff", "#1c120b;}", "url(x)"]) {
            assert.match(problemWith({ colors: { ...BRASS, background } }), /has to be written like/);
        }
    });

    it("keeps apps from looking like a question or a warning of wyco", () => {
        for (const background of ["#ffd23e", "#ffcf45", "#b3261e", "#c2410c"]) {
            assert.match(problemWith({ colors: { ...PAPER, background } }), /too close to the color/, background);
        }
        const css = fs.readFileSync(new URL("../../../apps/web-ui/src/styles.css", import.meta.url), "utf8");
        for (const [i, name] of ["ask", "stopped", "unasked"].entries()) {
            assert.ok(css.includes(`--${name}: ${RESERVED[i]!.color};`), name);
        }
    });

    it("belongs to views only", () => {
        const manifest = { purpose: "x", look: { colors: BRASS } };
        assert.ok(UnitManifestSchema.safeParse({ ...manifest, runs: "screen" }).success);
        assert.ok(!UnitManifestSchema.safeParse({ ...manifest, runs: "background" }).success);
    });

    it("goes into the page of the view", () => {
        const page = viewDocument({ colors: BRASS, edge_to_edge: true });
        assert.match(page, /:root\{color-scheme:dark;--bg:#1c120b;/);
        assert.match(page, /#root\{padding:0\}/);
        assert.doesNotMatch(viewDocument(), /padding:0\}\}<\/style>/);
    });
});
