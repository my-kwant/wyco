/**
 * What agents are told, in the order they need it:
 * - `instructionsFor` before they plan: what is connected, what an app can be, and where it appears.
 * - The tool descriptions while they plan and submit.
 * - `guideFor` once a plan is accepted: how to write each component the app has.
 *
 * Some clients cut instructions and descriptions after `MAX_DESCRIPTION_LENGTH` characters without
 * saying so. Answers are not cut, so anything longer belongs in a guide.
 */
import type { ApplicationManifest } from "@wyco/core";
import { DEFAULT_TILE_SPAN, WORKSPACE_COLUMNS } from "@wyco/core/shell";
import { viewGuide } from "@wyco/core/view";

export const MAX_DESCRIPTION_LENGTH = 2048;

/** Some clients go by these characters alone, so the first paragraph has to be enough. */
export const MAX_SUMMARY_LENGTH = 512;

const SUMMARY = `wyco lets you build small apps that run on the user's computer and use private data without showing it to you. Build one when the user wants something to look at, use or leave running, or an answer from \`sensitive\` data. For other answers, call the capability. Steps: wyco.list_apps (extend an app that fits), wyco.catalogue, wyco.plan_app, wyco.submit_source. The user approves it in the Trusted Shell.`;

const APPS = `An app has one or both of these components, and never two of the same:
- view (view.tsx): a React component the user sees. It can call capabilities, show props you give it, and follow the app's watcher. It runs only while it is open.
- watcher (watcher.ts): an RxJS program without a screen, which the user sees as "Background". It goes on when the view is closed, and can send values to the view and messages to the user's inbox.

Use no more than the job needs:
- Data you already have, such as a comparison or a calculator: a view with props and no capabilities.
- Live data or controls that matter while the user looks: a view that calls capabilities.
- Alerts, or history from before the view was opened: a view and a watcher. The watcher's switch is in the view's title bar, so do not leave out the view.
Make two apps for two unrelated jobs. Apps cannot save data yet: a view forgets everything when it closes, and a watcher when it stops. Say so if the user needs more.

The Trusted Shell has a list of apps on the left, a workspace in the middle and an inbox on the right. Each view is one tile in the workspace, beside other apps and at first ${DEFAULT_TILE_SPAN} of its ${WORKSPACE_COLUMNS} columns wide. Design a compact panel, not a web page.`;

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
    return `${SUMMARY}${connectedSources(sources)}\n\n${APPS}`;
}

export const PLAN_APP_DESCRIPTION = `Submit a wyco.json manifest: the app's components and what they may use. Answers with type declarations (environments.<component>.dts) a \`guide\` for each component. Read both before you write source.

Top-level keys, and no others: { id, name, version, purpose, capabilities, components }.
- id: letters, digits, '.', '_' and '-' only. Not the ID of another app in different case.
- name is the tile's title. purpose is what the user reads when they approve.
- components: { view?: { allowed_streams?, props_schema? }, watcher?: { output_schema } }. Set allowed_streams: ['watcher'] if the view shows what the watcher sends. output_schema is the JSON Schema of one value it sends, with additionalProperties: false.
- capabilities: [{ id, tier, used_by, confirm?, max_calls_per_minute?, input_constraints? }], each capability once. There is no 'channel' key. Use [] if the view only shows props.

In a capability:
- tier: the narrowest one with the fields you need.
- used_by: the components that call it, such as ['view'] or ['view', 'watcher'], and no others. A view needs no access to what it only gets through the watcher.
- input_constraints: a JSON Schema for the whole input, such as { properties: { targetTempC: { maximum: 60 } } }. Fields you leave out stay as they are.
- confirm: 'per_invocation' or 'typed_confirm', to ask the user where wyco would not.

wyco itself asks the user before every destructive call, before every call with an effect if any part of the app can read \`untrusted\` output, and before every \`external\` call if any part can read \`sensitive\` output. A watcher cannot wait for the user, so a call that asks always fails there. Make it from the view.`;

export const SUBMIT_SOURCE_DESCRIPTION = `Submit view.tsx, watcher.ts or both for a planned app, and optional initial props. Write them against the declarations and the \`guide\` from wyco.plan_app or wyco.get_app.

Answers with compiler diagnostics, or { ok: true, compiled, update, next_step }. It never contains user data. \`update\` is:
- \`active\`: the change is already live.
- \`awaiting_approval\`: the user has to allow more access.
- \`unfinished\`: other components still need source.

For a view, \`render\` says what it shows when opened with made-up data in a tile of usual size: visible text, shapes drawn, and problems, also those at smaller widths. Fix the problems and submit again. A \`broken\` view shows nothing, stops responding or leaves its page: the submission is refused and nothing changes for the user. If a view only shows something for particular values, supply them in sample_data. \`not_checked\` means it was not opened.

If wyco.list_apps shows \`last_update_declined\`, the user turned the last update down, and an app they already use has its draft set back to the version in use. Ask what they want before submitting it again.

If it shows \`paused_by\`, one of the app's sources changed, and the app has stopped. The user may be able to let it go on as it is, so ask them first. Otherwise plan it again with what wyco.catalogue offers now, and submit code that fits.`;

/** How to write a watcher. `viewGuide` is the same for views. */
const WATCHER_GUIDE = [
    "Default-export one RxJS Observable and do not subscribe to it: wyco does. If it errors or completes, the program ends, so handle failures inside it with retry or catchError.",
    "Import only from rxjs, @wyco/core and the @wyco modules in the declarations. There is no network, file system or DOM. For anything periodic use timer or interval from rxjs.",
    "Capabilities that read return an Observable, which makes the call when it is subscribed to. Those with an effect return a Promise.",
    "Every value you send is checked against output_schema. One that does not fit is dropped, and only the user is told.",
    "wyco keeps the last 100 values and repeats them to a view that opens or reconnects. So send the whole state each time, with any history inside it, and let the view show the latest value. Limit the length of that history.",
    "notify(level, message) from @wyco/core puts a message in the user's inbox, at most 30 a minute. Call it when something changes, such as a limit being passed, and not for every reading.",
    "The user starts it when they approve the app, or with the Background switch. It starts from nothing each time, and stays off after wyco restarts.",
];

/** For views that follow the app's watcher. */
const FOLLOW_WATCHER_GUIDE = [
    "watcher$ from @wyco/app is an Observable, not a function. It first repeats up to 100 earlier values, and does so again after a lost connection. Show the latest value instead of collecting them.",
    "watcher$ sends nothing new while the watcher is off, and does not say so. Until the first value arrives, tell the user to turn on Background in the title bar.",
];

/** How to write each component of an app. Goes with its type declarations. */
export function guideFor({
    components,
}: Pick<ApplicationManifest, "components">): Record<string, string[]> {
    const guide: Record<string, string[]> = {};
    if (components.view) {
        const followsWatcher = (components.view.allowed_streams ?? []).includes("watcher");
        guide.view = [...viewGuide(), ...(followsWatcher ? FOLLOW_WATCHER_GUIDE : [])];
    }
    if (components.watcher) {
        guide.watcher = WATCHER_GUIDE;
    }
    return guide;
}
