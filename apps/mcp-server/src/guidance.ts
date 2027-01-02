/**
 * What agents are told, in the order they need it:
 * - `instructionsFor` before they plan: what is connected, what a unit can be, and where it appears.
 * - The tool descriptions while they plan, try and submit.
 * - `guideFor` once a plan is accepted: how to write the code of a unit.
 *
 * Some clients cut instructions and descriptions after `MAX_DESCRIPTION_LENGTH` characters without
 * saying so. Answers are not cut, so anything longer belongs in a guide.
 */
import type { UnitManifest } from "@wyco/core";
import { runsPerCall } from "@wyco/core/shell";
import { viewGuide } from "@wyco/core/view";

export const MAX_DESCRIPTION_LENGTH = 2048;

/** Some clients go by these characters alone, so the first paragraph has to be enough. It can get this long. */
export const MAX_SUMMARY_LENGTH = 512;

const SUMMARY = `wyco lets you build small apps that run on the user's computer and use private data without showing it to you. Build one when the user wants something to look at, use or leave running, or an answer from \`sensitive\` data. For other answers, call the capability. Steps: wyco.list_units (extend one that fits), wyco.catalogue, wyco.plan_units, wyco.try_unit until it works, wyco.submit_units. The user approves it in the Trusted Shell.`;

const UNITS = `An app is made of units. A unit is one piece of code with a list of what it may use, and runs in one of two places:
- \`screen\`: a React view that the user sees. It can use capabilities and background units, and show input that you give it. It runs only while it is open.
- \`background\`: an RxJS program without a screen. It can send values to the units that use it, and messages to the user's inbox with \`core.notify\`. It runs while a view uses it, unless it changes something, like a mode: then views only see if it is on and what it sends, and can start it with a button. To run without a view, it has to be switched on: by the user, or by you with wyco.switch_unit. If it takes an input or gives a single answer, it runs once for each call instead.

Use no more than the job needs:
- Data you already have, such as a comparison: a view with an input, which uses nothing.
- Live data or controls that matter while the user looks: a view that uses capabilities.
- The same work for different things, or in several views: a background unit with an input.
- Something to start by asking you, such as a mode for the light: a background unit for each mode, without an input. What it changes goes back once it ends.
- Alerts, or history from before the view was opened: a background unit, and a view that uses it. Plan and submit both together, for one approval.
Units cannot save data yet, and forget everything when they stop. Say so if the user needs more.

Each view is a tile in the Trusted Shell: a compact panel, not a web page.`;

/**
 * Without the names, an agent asked for a market terminal cannot know that wyco has market data
 * until it reads the catalogue, and builds a web page instead.
 *
 * Names only: the user chose them in wyco.yaml, while descriptions are written by the servers.
 */
function connectedSources(names: string[]): string {
    const room = MAX_SUMMARY_LENGTH - SUMMARY.length;
    for (let shown = names.length; shown > 0; shown--) {
        const rest = names.length - shown;
        const list = names.slice(0, shown).join(", ") + (rest > 0 ? ` and ${rest} more` : "");
        const text = ` Connected now: ${list}. Apps need no keys for these.`;
        if (text.length <= room) {
            return text;
        }
    }
    return "";
}

/** What an agent reads when it connects. `sources` are the names of the connected servers. */
export function instructionsFor(sources: string[]): string {
    return `${SUMMARY}${connectedSources(sources)}\n\n${UNITS}`;
}

export const PLAN_UNITS_DESCRIPTION = `Plan one or more units that belong together. Answers with type \`declarations\` and a \`guide\`: read both before you write source.

units: { "<unit id>": { purpose, runs, uses, input?, output?, look? } }, and no other keys.
- The ID is also the title: "hot-shares" is shown as "Hot shares".
- purpose: the user reads it to approve.
- runs: 'screen' for a React view, 'background' for RxJS.
- uses: all it calls, by ID. A capability: { tier, optional?, confirm?, max_calls_per_minute?, input_constraints? }. Another unit: {} to follow it, or { start: true } if your code also starts one that changes something, such as a mode.
- input: the JSON Schema of an object. For a view, what you open it with. For a background unit, what the unit that uses it passes, such as { symbol }: each call then has a run of its own.
- output: only with 'background', and needed if a unit uses it: { shape, schema }. shape is 'stream', or 'request' for one answer to each call. schema is the JSON Schema of one value, with additionalProperties: false.
- look: only for a view with a style of its own: { colors: { background, text, line, accent }, dark_colors?, edge_to_edge? }, such as "#1c120b". Its title bar gets them too.

In uses:
- tier: the narrowest one with the fields you need.
- optional: true if the unit is still of use without it. The user can turn it off, and your code then finds undefined.
- A view needs no access to what it only gets through a background unit.
- input_constraints: a JSON Schema that narrows the input.
- confirm: 'per_invocation' or 'typed_confirm', to ask the user where wyco would not.

wyco itself asks the user before every action whose \`asks_when\` is \`always\`, before a \`tainted\` one if the unit can read \`untrusted\` output, and before every \`external\` call if it can read \`sensitive\` output. What a unit gets from another counts as everything that the other can read. In the background, wyco can only ask during a run for a view. Elsewhere such a call fails, so make it from the view. Only the user can switch that off.`;

export const TRY_UNIT_DESCRIPTION = `Send the code of a planned unit, and see what comes of it, as often as you need. It stays a draft, which only you can use: the user isn't asked, and what they have open doesn't change, until you call wyco.submit_units. Write it against the declarations and the \`guide\` from wyco.plan_units or wyco.get_unit. If the unit has code already, send only \`edits\` to it.

Answers with { ok, diagnostics?, warnings?, view?, next_step }, and never with user data. \`diagnostics\` say why the code can't be used yet. wyco keeps all that you send, so after that send only what changes. Without source and edits, it tries the latest code, which also shows how an existing view looks before you change it. Units that use each other are tried one by one, each with the latest plan of the others.

A view is opened with made-up data in a tile of usual size. \`view\` says what it shows: visible text, shapes drawn, and problems, also those at smaller widths and in the dark. Fix the problems. A \`broken\` view shows nothing, stops responding or leaves its page. If a view only shows something for particular values, supply them in sample_data. \`not_checked\` means it was not opened. wyco also opens it without each part that is \`optional\`, because the user can turn that off. Use \`without\` to look at that yourself.

Name its buttons in \`clicks\`, to see what they do before the user finds out. \`view.clicks\` says for each what the view called, with which input, and which text came or went. Nothing real is called or changed.

If the view counts seconds, moves, or reacts to what lasts, look at it at the seconds in \`watch\`, and say in \`timeline\` what arrives when. Time passes at once. \`view.moments\` says for each what the view called, and which text came or went since the one before. With \`screenshot\`, there is a picture of each, in the same order. Animations stand still in it, where they are at that moment. Everywhere else, a view is opened as for somebody who wants reduced motion.

A unit in the background is only built, and not run.`;

export const SUBMIT_UNITS_DESCRIPTION = `Hand your drafts over to the user, once they do all that was asked for. The user has nothing before that. Name all units that belong together, so that they are asked once about all of them.

The code is what you last sent with wyco.try_unit, and a view opens with the input that you last sent there. Answers with { ok: true, units, next_step }, or with \`diagnostics\` for each unit. If one unit is refused, none of them is handed over. \`update\` of a unit is:
- \`active\`: the change is already live, because the user has allowed all that it uses.
- \`awaiting_approval\`: the user has to allow it.
\`rebuilt\` lists other units that use these, and were built again to fit them.

If wyco.list_units shows \`last_update_declined\`, the user turned the last update down, and the code of a unit that they already use is the version in use again. Ask what they want before submitting it again. \`unwanted\` lists what they said they don't want, and then your draft is that update without these parts: change the code to go on without them.

\`turned_off\` lists optional parts that the user has turned off. Leave them optional: they stay off without a question.

If it shows \`paused_by\`, something that the unit uses changed, and the unit has stopped. The user may be able to let it go on as it is, so ask them first. Otherwise plan it again with what wyco.catalogue offers now, and submit code that fits.`;

/** How to write a unit in the background. `viewGuide` is the same for views. */
const BACKGROUND_GUIDE = [
    "If the Observable errors or completes, the program ends, so handle failures inside it with retry or catchError.",
    "Import only from rxjs and the @wyco modules in the declarations. There is no network, file system or DOM. For anything periodic use timer or interval from rxjs.",
    "Capabilities that read return an Observable, which makes the call when it is subscribed to. Actions return a Promise.",
    "Every value you send is checked against the output of the manifest. One that does not fit is dropped, and only the user is told.",
];

/** For those that have one run, whoever uses them. */
const SHARED_GUIDE = [
    "Default-export a function without arguments that returns an RxJS Observable, such as `export default () => interval(1000)`. wyco calls it and subscribes.",
    ...BACKGROUND_GUIDE,
    "wyco keeps the last 100 values and repeats them to a unit that starts to follow, or connects again. So send the whole state each time, with any history inside it. Limit the length of that history.",
    "It runs once, however many units follow it, and starts from nothing each time. If it has to go on without a view, switch it on with wyco.switch_unit once the user has approved it, also after wyco restarts. They can do the same in the list on the left of the shell.",
];

/** For those that have one run, and change something that only one app at a time may change. */
function modeGuide({ output }: UnitManifest): string[] {
    const change = "defer(() => scene({ name: \"focus\" })).pipe(retry({ delay: 5000 })";
    const once = output
        ? `concat(of({ on: true }), ${change}, ignoreElements()), NEVER)`
        : `concat(${change}), NEVER)`;
    return [
        "When it is switched on, it gets the device at once, so don't switch off another one first. Set all that it needs, also the brightness, because it starts with what the other one left. Don't put anything back: wyco does that once your program ends.",
        `So a program that sets the device only once must not end after that: \`export default () => ${once}\`.`,
        "One that changes it again and again ends with the first change that is refused, unless you catch the error of each: `concatMap((to) => color(to).catch(() => undefined))`.",
        ...(output
            ? [
                  "Send a value as soon as you start, before the first change, so that views show that it is on. They can't tell whose turn it is, so if they should show that too, send along what inControl() says.",
              ]
            : []),
        "takeControl() is for one that runs for long and needs the device only at times, such as during a build. Follow it only for that time: `running$.pipe(switchMap((running) => running ? takeControl().pipe(switchMap((mine) => (mine ? pattern$ : NEVER))) : EMPTY))`. It sends false until you have the device. Others don't need it.",
    ];
}

/** For those that run for each call. */
function perCallGuide({ input, output }: UnitManifest): string[] {
    const wanted = input ? "a function of its input" : "a function without arguments";
    return [
        `Default-export ${wanted} that returns an RxJS Observable${input ? ", such as `export default ({ symbol }: Input) => ...`" : ""}. wyco calls it in a new run for each call, which knows nothing of the others.`,
        ...BACKGROUND_GUIDE,
        output?.shape === "request"
            ? "The first value is the answer, and ends the run at once. Do everything else before you send it."
            : "Only its caller gets the values. The run ends when the caller unsubscribes, and starts again with the same input if the connection is lost.",
        "If wyco has to ask the user before a call, the call waits for them, so give it no short timeout. If they say no, it fails with USER_DENIED.",
    ];
}

const NOTIFY_GUIDE =
    "notify({ level, message }) from @wyco/core puts a message in the user's inbox, at most 30 a minute. Call it when something changes, such as a limit being passed, and not for every reading.";

/** For units with parts that the user can turn off. */
const OPTIONAL_GUIDE =
    "What is marked as optional is undefined while the user has turned it off. So call it with `?.`, also after you have checked it: `{scene && <button onClick={() => void scene?.({ name: \"focus\" })}>Focus</button>}`, or `forecast?.() ?? EMPTY` for an Observable. Leave out its button or its part of the screen then, and keep the rest working.";

/** For units that change something that only one app at a time may change, such as a light. */
const DEVICE_GUIDE =
    "Only one app at a time can change this device. You get it with your first change, and have it until you end. While another app has it, each change fails with NOT_IN_CONTROL. Catch that, go on, and simply make the next change when it is due: wyco asks the user if needed.";

/** For views that do so. */
const DEVICE_VIEW_GUIDE =
    "What the user presses always works, but another app can change the device later. So to mark which button is on, compare with a stream that sends how the device is set, if there is one: it sends every change, also those of other apps. Otherwise keep the name of the button that was pressed, and show it only while you are in control: `const isOn = pressed === name && mine`, with `mine` from inControl().";

/** For units that use others. */
const USES_UNITS_GUIDE = [
    "Each unit that you use is a function in @wyco/units, such as hotShares(), and returns an Observable. It first repeats up to 100 earlier values, and does so again after a lost connection. Show the latest value instead of collecting them.",
    "The other unit starts when you subscribe, unless it already runs. Until its first value arrives, say that it is starting.",
    "One that changes something, such as a mode for the light, doesn't start with that: gamingMode() only reads. It sends null while the mode is off, and its values while it is on, wherever it was started. Show just that, and don't work it out from the light, which other apps set too.",
    "One that takes an input or has `@shape request` has nothing to repeat: each subscription starts a run of its own, such as quotes({ symbol }). Unsubscribe to end it. A view can have 20 such runs at once, so give a unit a list instead of calling it for each item of a long one.",
];

/** For views that may start a unit that changes something. The button covers all that can happen, so agents need not work that out. */
const SWITCH_GUIDE = `gamingMode.start() runs the mode for as long as you are subscribed. That can interrupt another app, so do it when the user presses something, and not when your view opens. Use this for a button, and adapt only the texts:
\`\`\`
const [isOn, setIsOn] = useState(false);
const [wanted, setWanted] = useState(false);
useEffect(() => {
    const reading = gamingMode().subscribe((sent) => setIsOn(sent !== null));
    return () => reading.unsubscribe();
}, []);
useEffect(() => {
    if (wanted) {
        const stop = () => setWanted(false);
        const run = gamingMode.start().subscribe({ error: stop, complete: stop });
        return () => run.unsubscribe();
    }
}, [wanted]);

<button onClick={() => setWanted(!wanted && !isOn)}>{isOn ? "Gaming is on" : "Gaming is off"}</button>
{isOn && !wanted && <p>It was switched on elsewhere. Switch it off in the list on the left.</p>}
\`\`\``;

/** For programs that may start another one that changes something. */
const STARTS_UNITS_GUIDE =
    "gamingMode.start() runs the mode for as long as you are subscribed. That can interrupt another app, so subscribe only for as long as you need it.";

/** A planned unit, with the types of all that its code can use. */
export interface DeclaredUnit {
    manifest: UnitManifest;
    /** Missing if nothing could be worked out. */
    declarations?: string | null;
}

/** How to write the code of a unit. Its declarations say whether it can change a device. */
export function guideFor({ manifest, declarations }: DeclaredUnit): string[] {
    const used = Object.keys(manifest.uses);
    const usesUnits = used.some((id) => !id.includes("."));
    const startsUnits = Object.values(manifest.uses).some(({ start }) => start);
    const hasOptional = Object.values(manifest.uses).some(({ optional }) => optional);
    const changesDevice = declarations?.includes("export function takeControl()") ?? false;
    const background = runsPerCall(manifest) ? perCallGuide(manifest) : SHARED_GUIDE;
    return [
        ...(manifest.runs === "screen" ? viewGuide() : background),
        ...(hasOptional ? [OPTIONAL_GUIDE] : []),
        ...(manifest.uses["core.notify"] ? [NOTIFY_GUIDE] : []),
        ...(changesDevice ? [DEVICE_GUIDE] : []),
        ...(changesDevice && manifest.runs === "screen" ? [DEVICE_VIEW_GUIDE] : []),
        ...(changesDevice && manifest.runs === "background" && !runsPerCall(manifest) ? modeGuide(manifest) : []),
        ...(usesUnits ? USES_UNITS_GUIDE : []),
        ...(startsUnits ? [manifest.runs === "screen" ? SWITCH_GUIDE : STARTS_UNITS_GUIDE] : []),
    ];
}

/** Rules that are for the same units. */
export interface GuidePart {
    units: string[];
    rules: string[];
}

/** The same for units that are planned together, with each rule only once. */
export function guideForAll(planned: Readonly<Record<string, DeclaredUnit>>): GuidePart[] {
    const unitsOf = new Map<string, string[]>();
    for (const [id, unit] of Object.entries(planned)) {
        for (const rule of guideFor(unit)) {
            unitsOf.set(rule, [...(unitsOf.get(rule) ?? []), id]);
        }
    }

    const parts = new Map<string, GuidePart>();
    for (const [rule, units] of unitsOf) {
        const key = units.join(" ");
        const part = parts.get(key) ?? { units, rules: [] };
        part.rules.push(rule);
        parts.set(key, part);
    }
    return [...parts.values()];
}
