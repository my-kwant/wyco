import { z } from "zod";

/**
 * The colors that a view brings along for its tile. The shell paints the title bar with them and the view
 * gets them as its base colors, so both look like one piece. A view only names colors: the shell draws
 * everything around it, and keeps its own look for its questions and labels.
 */

/** Nothing else, because the shell writes these into its own styles. */
const ColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, "has to be written like #1c120b");

const ColorsSchema = z
    .object({
        background: ColorSchema,
        text: ColorSchema,
        /** Between the title bar and the view, and in tables and around fields. */
        line: ColorSchema,
        /** Buttons and links. */
        accent: ColorSchema,
    })
    .strict()
    .superRefine((colors, ctx) => {
        const { background, text, accent } = colors;
        for (const [name, color] of Object.entries({ text, accent })) {
            const found = contrast(color, background);
            if (found < MIN_CONTRAST) {
                refuse(ctx, name, `${color} is hard to read on ${background}: the contrast is ${found.toFixed(1)}, and has to be ${MIN_CONTRAST} or more`);
            }
        }
        const alike = RESERVED.find(({ color }) => difference(color, background) < MIN_DIFFERENCE);
        if (alike) {
            refuse(ctx, "background", `${background} is too close to the color that wyco uses for ${alike.meaning}`);
        }
    });
type Colors = z.infer<typeof ColorsSchema>;

export const LookSchema = z
    .object({
        /** In light and dark mode, if there are no `dark_colors`. */
        colors: ColorsSchema.optional(),
        dark_colors: ColorsSchema.optional(),
        /** Whether the view reaches the edges of its tile, without the usual space around it. */
        edge_to_edge: z.boolean().optional(),
    })
    .strict()
    .superRefine(({ colors, dark_colors: darkColors }, ctx) => {
        if (!darkColors) {
            return;
        }
        if (!colors) {
            refuse(ctx, "colors", "is missing. To look the same in light and dark mode, give only colors, without dark_colors");
        } else if (isDark(colors.background) || !isDark(darkColors.background)) {
            refuse(ctx, "dark_colors", "colors needs a light background then, and dark_colors a dark one. To look the same in both modes, give only colors");
        }
    });
export type Look = z.infer<typeof LookSchema>;

/** What the base styles of a view, and the title bar of its tile, are made of. */
export interface LookStyles {
    /** `light dark` follows the user's setting. */
    scheme: "light" | "dark" | "light dark";
    /** CSS values by the name of the variable, without its dashes. */
    variables: Record<"bg" | "surface" | "ink" | "muted" | "line" | "accent" | "accent-ink", string>;
}

const MIN_CONTRAST = 4.5;

/** Colors outside a view that always mean the same. In the stylesheet of the shell: --ask, --stopped and --unasked. */
export const RESERVED = [
    { color: "#ffd23e", meaning: "its questions" },
    { color: "#b3261e", meaning: "an app that it has stopped" },
    { color: "#c2410c", meaning: "a warning about agents" },
] as const;

/** In Oklab, where black and white are 1 apart. */
const MIN_DIFFERENCE = 0.1;

/** Undefined if the view has the usual colors. */
export function stylesOf({ colors, dark_colors: darkColors }: Look): LookStyles | undefined {
    if (!colors) {
        return undefined;
    }
    const light = allColors(colors);
    if (!darkColors) {
        return { scheme: isDark(colors.background) ? "dark" : "light", variables: light };
    }
    const dark = allColors(darkColors);
    const both = Object.entries(light).map(([name, color]) => {
        return [name, `light-dark(${color},${dark[name as keyof typeof dark]})`];
    });
    return { scheme: "light dark", variables: Object.fromEntries(both) as LookStyles["variables"] };
}

/** The four colors, and those that follow from them. */
function allColors({ background, text, line, accent }: Colors): LookStyles["variables"] {
    const surface = mix(text, background, 0.06);
    const muted = [0.7, 0.8, 0.9].map((share) => mix(text, background, share));
    return {
        bg: background,
        surface,
        ink: text,
        muted: muted.find((color) => contrast(color, surface) >= MIN_CONTRAST) ?? text,
        line,
        accent,
        "accent-ink": contrast("#ffffff", accent) > contrast("#000000", accent) ? "#ffffff" : "#000000",
    };
}

function refuse(ctx: z.RefinementCtx, field: string, message: string): void {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message });
}

/** Red, green and blue, from 0 to 1. */
function channels(color: string): [number, number, number] {
    const at = (start: number) => parseInt(color.slice(start, start + 2), 16) / 255;
    return [at(1), at(3), at(5)];
}

function linear(color: string): [number, number, number] {
    const toLinear = (value: number) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    const [red, green, blue] = channels(color);
    return [toLinear(red), toLinear(green), toLinear(blue)];
}

function luminance(color: string): number {
    const [red, green, blue] = linear(color);
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** As WCAG defines it, from 1 to 21. */
export function contrast(one: string, other: string): number {
    const [lighter, darker] = [luminance(one), luminance(other)].sort((a, b) => b - a) as [number, number];
    return (lighter + 0.05) / (darker + 0.05);
}

function isDark(color: string): boolean {
    return contrast(color, "#ffffff") > contrast(color, "#000000");
}

/** `share` of the first color in the second. */
function mix(one: string, other: string, share: number): string {
    const others = channels(other);
    const mixed = channels(one).map((value, i) => Math.round((value * share + others[i]! * (1 - share)) * 255));
    return `#${mixed.map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}

/** How different two colors look. */
function difference(one: string, other: string): number {
    const [a, b] = [oklab(one), oklab(other)];
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/** https://bottosson.github.io/posts/oklab */
function oklab(color: string): [number, number, number] {
    const [red, green, blue] = linear(color);
    const l = Math.cbrt(0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue);
    const m = Math.cbrt(0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue);
    const s = Math.cbrt(0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue);
    return [
        0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
        1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
        0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    ];
}
