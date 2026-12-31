import { pairingLink } from "./shell-window.js";

// Prints a fresh one-time link that signs a browser in to the Trusted Shell.
try {
    console.log(`Open the Trusted Shell (link works once, for 5 minutes):\n${await pairingLink()}`);
} catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
}
