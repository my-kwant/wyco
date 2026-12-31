import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noNetwork } from "./preview/browser.js";

const STATE_DIR = process.env.WYCO_STATE_DIR ?? path.join(os.homedir(), ".wyco");

/** The browser profile of the shell's own window on this computer. */
export const SHELL_PROFILE = path.join(STATE_DIR, "shell-window");

/** Asks the running daemon for a link that signs a browser in to the shell. It works once, for 5 minutes. */
export async function pairingLink(): Promise<string> {
    const base = `http://127.0.0.1:${Number(process.env.WYCO_PORT ?? 3000)}`;
    try {
        const token = fs.readFileSync(path.join(STATE_DIR, "shell-token"), "utf8").trim();
        const res = await fetch(`${base}/shell/pair-code`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) {
            throw new Error(`daemon answered ${res.status}`);
        }
        const { code } = (await res.json()) as { code: string };
        return `${base}/#pair=${code}`;
    } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(`Could not get a pairing link from ${base}: ${reason}`);
    }
}

/**
 * What Chrome needs to open a window for the shell alone. A view in it can't go around wyco, because the
 * window reaches wyco and nothing else.
 */
export function shellFlags(link: string, profile: string): string[] {
    return [
        `--app=${link}`,
        // Its own, because Chrome ignores all flags if the profile is open already
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        ...noNetwork(new URL(link).host),
    ];
}

/** The same as commands for a terminal on another computer, by its system. */
export function shellCommands(link: string): Record<string, string> {
    // Double quotes, so that each terminal fills in $HOME
    const quoted = (flags: string[]) => flags.map((flag) => `"${flag}"`).join(" ");
    const flags = quoted(shellFlags(link, "$HOME/.wyco-shell-window"));
    const windowsFlags = quoted(shellFlags(link, "$HOME\\.wyco-shell-window"));
    return {
        Linux: `google-chrome ${flags}`,
        macOS: `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ${flags}`,
        "Windows, in PowerShell": `& "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" ${windowsFlags}`,
    };
}
