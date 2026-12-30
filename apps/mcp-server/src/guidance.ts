/**
 * What agents are told, in the order they need it:
 * - `instructionsFor` before they plan: what is connected, what a unit can be, and where it appears.
 * - The tool descriptions while they plan and submit.
 * - `guideFor` once a plan is accepted: how to write the code of a unit.
 *
 * Some clients cut instructions and descriptions after `MAX_DESCRIPTION_LENGTH` characters without
 * saying so. Answers are not cut, so anything longer belongs in a guide.
 */
import type { UnitManifest } from "@wyco/core";
import { DEFAULT_TILE_SPAN, WORKSPACE_COLUMNS } from "@wyco/core/shell";
import { viewGuide } from "@wyco/core/view";

export const MAX_DESCRIPTION_LENGTH = 2048;

/** Some clients go by these characters alone, so the first paragraph has to be enough. */
export const MAX_SUMMARY_LENGTH = 512;

const SUMMARY = `wyco lets you build small apps that run on the user's computer and use private data without showing it to you. Build one when the user wants something to look at, use or leave running, or an answer from \`sensitive\` data. For other answers, call the capability. Steps: wyco.list_units (extend one that fits), wyco.catalogue, wyco.plan_units, wyco.submit_source. The user approves it in the Trusted Shell.`;

const UNITS = `An app is made of units. A unit is one piece of code with a list of what it may use, and runs in one of two places:
- \`screen\`: a React view that the user sees. It can use capabilities and background units, and show input that you give it. It runs only while it is open.
- \`background\`: an RxJS program without a screen. It can send values to the units that use it, and messages to the user's inbox. It runs while a view uses it. The user can also switch it on, and then it goes on without a view.

Use no more than the job needs:
- Data you already have, such as a comparison or a calculator: a view with an input, which uses nothing.
- Live data or controls that matter while the user looks: a view that uses capabilities.
- Alerts, or history from before the view was opened: a background unit, and a view that uses it. Plan and submit them together, and the user approves both with one click.
Units cannot save data yet: a view forgets everything when it closes, and a background unit when it stops. Say so if the user needs more.

The Trusted Shell has a list of all units on the left, a workspace in the middle and an inbox on the right. Each view is one tile in the workspace, beside others and at first ${DEFAULT_TILE_SPAN} of its ${WORKSPACE_COLUMNS} columns wide. Design a compact panel, not a web page.`;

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

export const PLAN_UNITS_DESCRIPTION = `Submit the manifests of one or more units that belong together. Answers for each unit with type \`declarations\` and a \`guide\`. Read both before you write source.

units: { "<unit id>": { purpose, runs, uses, input?, output? } }, and no other keys.
- The ID has letters, digits, '_' and '-', and no dot. It is also the title: "hot-shares" is shown as "Hot shares".
- purpose is what the user reads when they approve.
- runs: 'screen' for a React view, 'background' for an RxJS program.
- uses: all that its code calls, as { "<capability or unit id>": { tier, confirm?, max_calls_per_minute?, input_constraints? } }. Use {} for nothing.
- input: only with 'screen'. The JSON Schema of what you open the view with.
- output: only with 'background', and needed if a unit uses it: { shape: 'stream', schema }. schema is the JSON Schema of one value it sends, with additionalProperties: false.

In uses:
- tier: the narrowest one with the fields you need. Leave it out for a unit.
- A view needs no access to what it only gets through a background unit.
- input_constraints: a JSON Schema for the whole input, such as { properties: { targetTempC: { maximum: 60 } } }. Fields you leave out stay as they are.
- confirm: 'per_invocation' or 'typed_confirm', to ask the user where wyco would not.

wyco itself asks the user before every destructive call, before every call with an effect if the unit can read \`untrusted\` output, and before every \`external\` call if it can read \`sensitive\` output. What a unit gets from another counts as everything that the other can read. A background unit cannot wait for the user, so a call that asks always fails there. Make it from the view.`;

export const SUBMIT_SOURCE_DESCRIPTION = `Submit the source of a planned unit. Write it against the declarations and the \`guide\` from wyco.plan_units or wyco.get_unit.

If it uses other new units, or no longer fits the others without a change to them, put those into \`with\`. The user is then asked once about all of them. You can also submit new units one by one, each after those that it uses, but then the user may be asked about each.

Answers with compiler \`diagnostics\` for each unit, or { ok: true, units, next_step }. If one unit is refused, nothing changes for any of them. It never contains user data. \`update\` of a unit is:
- \`active\`: the change is already live.
- \`awaiting_approval\`: the user has to allow it.
\`rebuilt\` lists other units that use these, and were built again to fit them.

For a view, \`render\` says what it shows when opened with made-up data in a tile of usual size: visible text, shapes drawn, and problems, also those at smaller widths. Fix the problems and submit again. A \`broken\` view shows nothing, stops responding or leaves its page, so it is refused. If a view only shows something for particular values, supply them in sample_data. \`not_checked\` means it was not opened.

If wyco.list_units shows \`last_update_declined\`, the user turned the last update down, and a unit they already use has its draft set back to the version in use. Ask what they want before submitting it again.

If it shows \`paused_by\`, something that the unit uses changed, and the unit has stopped. The user may be able to let it go on as it is, so ask them first. Otherwise plan it again with what wyco.catalogue offers now, and submit code that fits.`;

/** How to write a unit in the background. `viewGuide` is the same for views. */
const BACKGROUND_GUIDE = [
    "Default-export a function without arguments that returns an RxJS Observable, such as `export default () => interval(1000)`. wyco calls it and subscribes. If the Observable errors or completes, the program ends, so handle failures inside it with retry or catchError.",
    "Import only from rxjs, @wyco/core and the @wyco modules in the declarations. There is no network, file system or DOM. For anything periodic use timer or interval from rxjs.",
    "Capabilities that read return an Observable, which makes the call when it is subscribed to. Those with an effect return a Promise.",
    "Every value you send is checked against the output of the manifest. One that does not fit is dropped, and only the user is told.",
    "wyco keeps the last 100 values and repeats them to a unit that starts to follow, or connects again. So send the whole state each time, with any history inside it. Limit the length of that history.",
    "notify(level, message) from @wyco/core puts a message in the user's inbox, at most 30 a minute. Call it when something changes, such as a limit being passed, and not for every reading.",
    "It runs once, however many units follow it, and starts from nothing each time. If it has to go on without a view, tell the user to switch it on in the list on the left of the shell, also after wyco restarts.",
];

/** For units that use others. */
const USES_UNITS_GUIDE = [
    "Each unit that you use is a function in @wyco/units, such as hotShares(), and returns an Observable. It first repeats up to 100 earlier values, and does so again after a lost connection. Show the latest value instead of collecting them.",
    "The other unit starts when you subscribe, unless it already runs. Until its first value arrives, say that it is starting.",
];

/** How to write the code of a unit. Goes with its type declarations. */
export function guideFor({ runs, uses }: Pick<UnitManifest, "runs" | "uses">): string[] {
    const usesUnits = Object.keys(uses).some((id) => !id.includes("."));
    return [
        ...(runs === "screen" ? viewGuide() : BACKGROUND_GUIDE),
        ...(usesUnits ? USES_UNITS_GUIDE : []),
    ];
}
