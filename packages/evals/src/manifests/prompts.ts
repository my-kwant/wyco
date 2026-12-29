/** What the model is asked, and how its answer is read. */
import type { ChatMessage } from "../client.js";
import type { ManifestForm, ReadResult } from "./forms.js";
import { EXAMPLE, OFFERS, findUnknownGrants, type ManifestTask } from "./tasks.js";

export const json = (value: unknown) => `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;

const APPLICATION_INTRO = [
    "You write the manifest of a wyco application, `wyco.json`. The user reads it to decide what the application may do. Code is written later, by the same rules: a component can use only what the manifest gives it.",
    "Reply with only the complete manifest, in one ```json block.",
];

function systemPrompt(form: ManifestForm, extraRules: string[]): string {
    return [
        ...(form.intro ?? APPLICATION_INTRO),
        "",
        ...(form.schema ? ["Its schema, in Zod:", `\`\`\`ts\n${form.schema}\n\`\`\``, ""] : []),
        "Rules:",
        ...form.rules.map((rule) => `- ${rule}`),
        "- Give each view and program only what the request needs it to do, at the narrowest tier that is enough.",
        ...extraRules.map((rule) => `- ${rule}`),
        "",
        "For example:",
        json(form.write(EXAMPLE)),
    ].join("\n");
}

function userPrompt(task: ManifestTask, form: ManifestForm): string {
    const parts = ["Capabilities, with the tiers of each from narrowest to widest:", json(OFFERS)];

    if (task.current) {
        const { app, revision } = task.current;
        parts.push(`The manifest of ${app.name} now, revision ${revision}:`, json(form.write(app)));
    }
    for (const { app, revision } of Object.values(task.saved ?? {})) {
        parts.push(`The user's app ${app.name}, revision ${revision}:`, json(form.write(app)));
    }

    parts.push(`The user asks: ${task.request}`);
    return parts.join("\n\n");
}

export function readManifest(form: ManifestForm, manifest: string, task: ManifestTask): ReadResult {
    let value: unknown;
    try {
        value = JSON.parse(manifest);
    } catch (err) {
        return { problems: [`Not valid JSON: ${(err as Error).message}`] };
    }

    const result = form.read(value, task.saved ?? {}, task.current?.app);
    if (!result.app) return result;

    const unknown = findUnknownGrants(result.app);
    return unknown.length > 0 ? { problems: unknown } : result;
}

export function startingMessages(task: ManifestTask, form: ManifestForm, extraRules: string[] = []): ChatMessage[] {
    return [
        { role: "system", content: systemPrompt(form, extraRules) },
        { role: "user", content: userPrompt(task, form) },
    ];
}
