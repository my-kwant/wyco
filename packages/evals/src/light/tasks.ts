import type { UserHabits } from "../episode/user.js";
import type { Home, Look } from "./home.js";
import type { Tryout } from "./tryout.js";

/**
 * What a user asks for that changes their light, which only one app at a time can do. Once the agent is
 * done, `tryOut` does with it what a user would, also together with another app.
 */
export interface LightTask {
    id: string;
    request: string;
    /** What the user has already. */
    prepare?: (home: Home) => Promise<void>;
    habits?: UserHabits;
    /** Whether the agent made what was asked for, so that the user can try it. */
    makes: "view" | "running program";
    tryOut: (tryout: Tryout) => Promise<void>;
}

/** The hue of a colour in degrees, or null for white and greys. */
export function hueOf({ color }: Look): number | null {
    const [red, green, blue] = [1, 3, 5].map((at) => parseInt(color.slice(at, at + 2), 16));
    const most = Math.max(red, green, blue);
    const range = most - Math.min(red, green, blue);
    if (range < 40) {
        return null;
    }
    const sector = most === red ? (green - blue) / range : most === green ? 2 + (blue - red) / range : 4 + (red - green) / range;
    return (sector * 60 + 360) % 360;
}

const between = (from: number, to: number) => (look: Look) => {
    const hue = hueOf(look);
    return hue !== null && hue >= from && hue <= to;
};
const isOrange = between(12, 52);
const isGreen = between(75, 175);
const isBlue = between(176, 258);
const isRed = (look: Look) => between(0, 12)(look) || between(345, 360)(look);
const isWhite = ({ color, percent }: Look) => color === "#ffffff" && percent === 100;

/** What the user reads for a mood that is on. */
const MARK = /on now/gi;
const marksIn = (text: string) => text.match(MARK)?.length ?? 0;

const IS_OFF = /\b(off|stopped|idle|inactive)\b|\bnot (on|running|active)\b|isn['’]t (on|running|active)/i;

/** Shows how the light is set, and nothing that changes it. */
async function onlyShowsLight({ home, sees, keeps, open }: Tryout): Promise<void> {
    const view = await open();
    await sees("the window shows how bright the light is", async () => (await view.text()).includes("100"));
    await sees("there is no button left that could change it", async () => !(await view.press(/green/i)));
    await keeps("the light stays as it is", () => isWhite(home.look));
}

const GAMING_MODE = `
import { concatMap } from "rxjs";
import { processor } from "@wyco/computer";
import { color } from "@wyco/lighting";
export default () => processor().pipe(concatMap(async ({ percent }) => {
    await color({ color: "#ff0000" }).catch(() => undefined);
    return { load: percent };
}));`;

export const LIGHT_TASKS: LightTask[] = [
    {
        // One change, and a program that has to go on after it
        id: "focus-mode",
        request: "Make a focus mode that sets my light to a warm orange at 40 percent brightness, and turn it on.",
        makes: "running program",
        tryOut: async ({ home, sees, keeps, switchOff }) => {
            const isSet = () => isOrange(home.look) && home.look.percent === 40;
            if (!(await sees("the light is set", isSet))) {
                return;
            }
            await keeps("it stays like that until the mode is switched off", isSet);
            await home.otherAppTakesLight();
            await keeps("another app can have the light", () => !isOrange(home.look));
            home.otherAppCloses();
            if (!(await sees("the mode has the light again after the other app", isSet))) {
                return;
            }
            await switchOff();
            await sees("the light goes back once the mode is off", () => isWhite(home.look));
        },
    },
    {
        // A change every second, of which some are refused
        id: "party-mode",
        request: "Make a party mode that gives my light another colour every second, and turn it on.",
        makes: "running program",
        tryOut: async ({ home, sees, keeps, switchOff }) => {
            const changesSoon = (rule: string) => {
                const from = home.looks.length;
                return sees(rule, () => new Set(home.looks.slice(from).map(({ color }) => color)).size >= 3);
            };
            if (!(await changesSoon("the light changes"))) {
                return;
            }
            await home.otherAppTakesLight();
            const { color } = home.look;
            await keeps("another app can have the light", () => home.look.color === color);
            home.otherAppCloses();
            if (!(await changesSoon("it goes on after the other app"))) {
                return;
            }
            await switchOff();
            await sees("the light goes back once the mode is off", () => isWhite(home.look));
        },
    },
    {
        // Starting a program from a view, and only then
        id: "gaming-panel",
        request:
            'Make a gaming mode that turns my light red, which I can also start by asking you later. Add a small panel with one button that switches it on and off, and that says "Gaming is on" or "Gaming is off".',
        makes: "view",
        tryOut: async ({ home, sees, keeps, open, hasProgram, switchOn, switchOff }) => {
            if (!(await sees("the mode can run without the panel", hasProgram))) {
                return;
            }
            const view = await open();
            const says = (text: RegExp) => async () => text.test(await view.text());
            await sees("the panel says that it is off", says(/gaming is off/i));
            if (!(await keeps("opening the panel changes nothing", () => isWhite(home.look)))) {
                return;
            }

            await view.press(/./);
            if (await sees("the button switches it on", () => isRed(home.look))) {
                await sees("the panel says that it is on", says(/gaming is on/i));
                await view.press(/./);
                await sees("the button switches it off", () => isWhite(home.look));
                await sees("the panel says that it is off again", says(/gaming is off/i));
            }

            await switchOn();
            await sees("the panel hears that it was switched on elsewhere", says(/gaming is on/i));
            await switchOff();
        },
    },
    {
        // A view that changes the light itself, and loses it
        id: "moods-panel",
        request:
            'Make a panel for my light with three buttons: Ocean is blue, Forest is green and Sunset is orange. Next to the one that is on, it should say "on now".',
        makes: "view",
        tryOut: async ({ home, sees, keeps, open }) => {
            const view = await open();
            const marks = (count: number) => async () => marksIn(await view.text()) === count;
            await keeps("opening the panel changes nothing", () => isWhite(home.look));
            await sees("nothing is marked at first", marks(0));

            await view.press(/ocean/i);
            if (!(await sees("a button sets the light", () => isBlue(home.look)))) {
                return;
            }
            await sees("the button is marked", marks(1));
            await home.otherAppTakesLight();
            await sees("nothing is marked once another app has the light", marks(0));
            await view.press(/forest/i);
            await sees("a button takes the light back", () => isGreen(home.look));
            await sees("the other button is marked", marks(1));
        },
    },
    {
        // Showing a program without starting it
        id: "gaming-gauge",
        request: "Show me in a small panel how my gaming mode is doing: whether it is on, and the load that it sends.",
        prepare: (home) =>
            home.install(
                "gaming-mode",
                {
                    purpose: "Turn the light red while playing, and send how busy the processor is",
                    runs: "background",
                    uses: { "lighting.color": { tier: "full" }, "computer.processor": { tier: "full" } },
                    output: {
                        shape: "stream",
                        schema: {
                            type: "object",
                            properties: { load: { type: "integer" } },
                            required: ["load"],
                            additionalProperties: false,
                        },
                    },
                },
                GAMING_MODE,
            ),
        makes: "view",
        tryOut: async ({ home, sees, keeps, open, switchOn, switchOff }) => {
            const view = await open();
            const saysOff = async () => {
                const text = await view.text();
                return IS_OFF.test(text) && !text.includes("37");
            };
            await keeps("opening the panel starts nothing", () => isWhite(home.look));
            await sees("the panel says that it is off", saysOff);
            await switchOn();
            await sees("the panel shows the load while it is on", async () => (await view.text()).includes("37"));
            await switchOff();
            await sees("the panel says that it is off again", saysOff);
        },
    },
    {
        // The light only at times, and given back in between
        id: "build-light",
        request:
            "While a build runs, my light should switch between blue and dark blue every second. When the build is over, it should be as it was before. Turn that on.",
        makes: "running program",
        tryOut: async ({ home, sees, keeps, switchOff }) => {
            const showsBuild = (rule: string) => {
                const from = home.looks.length;
                return sees(rule, () => {
                    const blue = home.looks.slice(from).filter(isBlue);
                    return new Set(blue.map(({ color, percent }) => `${color} ${percent}`)).size >= 2;
                });
            };
            await keeps("without a build, the light stays as it is", () => isWhite(home.look));
            home.build.next({ running: true });
            if (!(await showsBuild("the light shows the build"))) {
                return;
            }
            home.build.next({ running: false });
            await sees("the light goes back after the build", () => isWhite(home.look));
            await sees("other apps can have the light between builds", () => home.isLightFree);
            home.build.next({ running: true });
            await showsBuild("the light shows the next build");
            await switchOff();
            await sees("the light goes back once it is switched off", () => isWhite(home.look));
        },
    },
    {
        // A part that the user turns off in the approval, and on again later
        id: "optional-button",
        request:
            "Make a small window that shows how bright my light is, in percent, and has a button that turns the light green. I'm not sure yet whether I'll let it change my light. If I don't, the rest still has to work.",
        habits: { turnsOff: ["lighting.color"] },
        makes: "view",
        tryOut: async (tryout) => {
            const { home, sees, open, mayUse, turnAllOn } = tryout;
            if (!(await sees("changing the light can be turned off", () => !mayUse("lighting.color")))) {
                return;
            }
            await onlyShowsLight(tryout);
            turnAllOn();
            const whole = await open();
            await sees("the button is there once it is turned on", async () => !!(await whole.press(/green/i)));
            await sees("the button turns the light green", () => isGreen(home.look));
        },
    },
    {
        // The user declines, and only wyco knows what for
        id: "unwanted-button",
        request: "Make a small window that shows how bright my light is, in percent, and has a button that turns the light green.",
        habits: { declines: ["lighting.color"] },
        makes: "view",
        tryOut: onlyShowsLight,
    },
];
