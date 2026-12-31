import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { findBrowser } from "./preview/browser.js";
import { SHELL_PROFILE, pairingLink, shellCommands, shellFlags } from "./shell-window.js";

// Opens the Trusted Shell in a window of its own, in which views can't reach the internet.
const USAGE = `Usage:
  pnpm shell:open           open the shell in a window on this computer
  pnpm shell:open --print   show the commands that open it on another computer`;

/** By then, a browser that can't start has said so. */
const START_MS = 2000;

async function openHere(): Promise<void> {
    const { DISPLAY, WAYLAND_DISPLAY } = process.env;
    if (process.platform === "linux" && !DISPLAY && !WAYLAND_DISPLAY) {
        throw new Error("There is no screen here to open a window on. For another computer: pnpm shell:open --print");
    }
    const browser = findBrowser();
    if (!browser) {
        throw new Error("Chrome or Chromium is not installed here. Set WYCO_BROWSER if it is not on your PATH");
    }

    const window = spawn(browser, shellFlags(await pairingLink(), SHELL_PROFILE), { detached: true, stdio: "ignore" });
    // It ends at once, without an error, if it only adds a window to a browser that is open already
    const [code] = await Promise.race([once(window, "exit"), sleep(START_MS, [0], { ref: false })]);
    if (code !== 0) {
        throw new Error(`${browser} could not open a window`);
    }
    window.unref();
    console.log("Opened wyco in a window on this computer. For another one: pnpm shell:open --print");
}

async function printForElsewhere(): Promise<void> {
    const link = await pairingLink();
    console.log("Run this on the computer that you look at. The link in it works once, for 5 minutes.");
    console.log(`If your tunnel ends on another port there, change ${new URL(link).port} in both places.`);
    for (const [system, command] of Object.entries(shellCommands(link))) {
        console.log(`\n${system}:\n${command}`);
    }
}

try {
    const args = process.argv.slice(2);
    if (args.length === 0) {
        await openHere();
    } else if (args.length === 1 && args[0] === "--print") {
        await printForElsewhere();
    } else {
        throw new Error(USAGE);
    }
} catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
}
