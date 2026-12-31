import type { UnitManifest } from "@wyco/core";

/** Units that belong together, by ID. The last one uses the others. */
export type Demo = Record<string, { manifest: UnitManifest; source: string }>;

/** The files in `examples/apps`. Each folder has a `wyco.json`, and the code of each unit in it. */
const FILES = import.meta.glob<string>("../../../examples/apps/*/*", {
    query: "?raw",
    import: "default",
    eager: true,
});

export function mainUnitOf(demo: Demo): string {
    return Object.keys(demo).at(-1)!;
}

function readDemo(folder: string): Demo {
    const { units } = JSON.parse(FILES[`${folder}/wyco.json`]!) as { units: Record<string, UnitManifest> };
    return Object.fromEntries(
        Object.entries(units).map(([id, manifest]) => {
            const file = `${folder}/${id}.${manifest.runs === "screen" ? "tsx" : "ts"}`;
            return [id, { manifest, source: FILES[file]! }];
        }),
    );
}

/** Offered only when the sources they need are running. */
export const DEMOS: Demo[] = Object.keys(FILES)
    .filter((file) => file.endsWith("/wyco.json"))
    .map((file) => readDemo(file.slice(0, -"/wyco.json".length)));
