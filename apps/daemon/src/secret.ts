import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { Writable } from "node:stream";
import { SECRET_NAME, SecretStore } from "./sources/secrets.js";

// Saves, lists and removes keys for sources. Values are never taken as arguments, which would
// leave them in the shell history, and never printed.
const USAGE = `Usage:
  pnpm secret NAME            save a key (asks for the value)
  pnpm secret --remove NAME   delete a key
  pnpm secret                 list saved names`;

async function readValue(name: string): Promise<string> {
    if (!process.stdin.isTTY) {
        let piped = "";
        for await (const chunk of process.stdin) piped += String(chunk);
        return piped.trim();
    }
    process.stdout.write(`${name} (hidden): `);
    const silent = new Writable({ write: (_chunk, _enc, done) => done() });
    const rl = readline.createInterface({ input: process.stdin, output: silent, terminal: true });
    try {
        return await new Promise<string>((resolve, reject) => {
            rl.question("", (answer) => resolve(answer.trim()));
            rl.once("SIGINT", () => reject(new Error("Cancelled")));
            rl.once("close", () => reject(new Error("Cancelled")));
        });
    } finally {
        rl.close();
        process.stdout.write("\n");
    }
}

try {
    const stateDir = process.env.WYCO_STATE_DIR ?? path.join(os.homedir(), ".wyco");
    const store = new SecretStore(stateDir);
    const args = process.argv.slice(2);
    const removing = args[0] === "--remove";
    const name = removing ? args[1] : args[0];

    if (args.length === 0) {
        const names = store.names();
        console.log(names.length > 0 ? names.join("\n") : `No keys saved.\n\n${USAGE}`);
    } else if (!name || !SECRET_NAME.test(name) || args.length !== (removing ? 2 : 1)) {
        throw new Error(USAGE);
    } else if (removing) {
        console.log(store.remove(name) ? `Removed ${name}. Restart wyco to apply.` : `${name} is not saved.`);
    } else {
        store.set(name, await readValue(name));
        console.log(`Saved ${name}. Restart wyco to apply.`);
    }
} catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
}
