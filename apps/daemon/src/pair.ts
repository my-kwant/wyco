import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Prints a fresh one-time link that signs a browser in to the Trusted Shell.
const stateDir = process.env.WYCO_STATE_DIR ?? path.join(os.homedir(), ".wyco");
const port = Number(process.env.WYCO_PORT ?? 3000);
const base = `http://127.0.0.1:${port}`;

try {
    const token = fs.readFileSync(path.join(stateDir, "shell-token"), "utf8").trim();
    const res = await fetch(`${base}/shell/pair-code`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
        throw new Error(`daemon answered ${res.status}`);
    }
    const { code } = (await res.json()) as { code: string };
    console.log(`Open the Trusted Shell (link works once, for 5 minutes):\n${base}/#pair=${code}`);
} catch (err) {
    console.error(
        `Could not get a pairing link from ${base}: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
}
