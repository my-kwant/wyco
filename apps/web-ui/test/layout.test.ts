import assert from "node:assert/strict";
import fs from "node:fs";
import { it } from "node:test";
import { SHELL_FRAME, WORKSPACE_COLUMNS } from "@wyco/core/shell";

// Agents are told how wide a tile is, and the render check opens views at that width
it("the stylesheet lays out the workspace with the numbers that agents are told", () => {
    const css = fs.readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
    const { appList, inbox, padding, tileGap } = SHELL_FRAME;

    for (const rule of [
        `.shell[data-inbox="true"] { grid-template-columns: ${appList}px minmax(0, 1fr) ${inbox}px; }`,
        `.main { overflow-y: auto; padding: ${padding}px ${padding}px `,
        `.canvas { display: grid; grid-template-columns: repeat(${WORKSPACE_COLUMNS}, minmax(0, 1fr)); column-gap: ${tileGap}px;`,
    ]) {
        assert.ok(css.includes(rule), `Change SHELL_FRAME in packages/core/src/shell.ts too: ${rule}`);
    }
});
