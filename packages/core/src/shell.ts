/**
 * How the shell shows views. The shell lays out its tiles with these numbers, agents are told
 * about them, and the render check opens views at the widths that follow from them.
 */

/** The workspace is a grid, and each open view is a tile in it. Widths are in columns. */
export const WORKSPACE_COLUMNS = 12;
export const DEFAULT_TILE_SPAN = 6;
export const MIN_TILE_SPAN = 3;

/** In pixels. A tile follows its content between the first two, and the user can go up to the last. */
export const MIN_TILE_HEIGHT = 120;
export const MAX_AUTO_TILE_HEIGHT = 900;
export const MAX_TILE_HEIGHT = 1600;

/** What takes up width around the tiles, in pixels. The shell's stylesheet has the same numbers. */
export const SHELL_FRAME = { appList: 232, inbox: 364, padding: 12, tileGap: 12 } as const;

/** Some systems draw it over the page instead, which leaves a little more room. */
const SCROLLBAR = 15;

/** A tile that nobody has resized, in a window with the inbox open, as it is at first. */
function defaultTileWidth(windowWidth: number): number {
    const { appList, inbox, padding, tileGap } = SHELL_FRAME;
    const workspace = windowWidth - appList - inbox - 2 * padding - SCROLLBAR;
    const column = (workspace - (WORKSPACE_COLUMNS - 1) * tileGap) / WORKSPACE_COLUMNS;
    return Math.floor(DEFAULT_TILE_SPAN * column + (DEFAULT_TILE_SPAN - 1) * tileGap);
}

/** Default tiles on a laptop and on a full HD screen, in pixels. */
export const USUAL_TILE_WIDTHS = {
    from: defaultTileWidth(1440),
    to: defaultTileWidth(1920),
} as const;

/** A phone, or a tile the user made small. The shell allows less, but no view has to fit that. */
export const NARROWEST_TILE_WIDTH = 280;

/** What people read instead of the ID: "hot-shares" is "Hot shares". */
export function unitTitle(id: string): string {
    const words = id.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[-_\s]+/).filter(Boolean);
    const text = words.join(" ");
    return text.charAt(0).toUpperCase() + text.slice(1);
}
