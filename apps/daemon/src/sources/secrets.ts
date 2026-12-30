import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Writes a file only the current OS user can read, replacing it in one step. */
export function writePrivate(file: string, content: string): void {
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
}

/**
 * Keys for sources, kept in `<stateDir>/secrets.json` and out of `wyco.yaml`.
 * The file is private to the OS user but not encrypted.
 */
export class SecretStore {
    private readonly file: string;

    constructor(stateDir: string) {
        this.file = path.join(stateDir, "secrets.json");
    }

    names(): string[] {
        return [...this.read().keys()].sort();
    }

    get(name: string): string | undefined {
        return this.read().get(name);
    }

    set(name: string, value: string): void {
        if (!SECRET_NAME.test(name)) {
            throw new Error("A name uses letters, digits and underscores");
        }
        if (!value) {
            throw new Error("The value is empty");
        }
        this.write(this.read().set(name, value));
    }

    remove(name: string): boolean {
        const secrets = this.read();
        const removed = secrets.delete(name);
        if (removed) {
            this.write(secrets);
        }
        return removed;
    }

    private read(): Map<string, string> {
        if (!fs.existsSync(this.file)) {
            return new Map();
        }
        fs.chmodSync(this.file, 0o600);
        let saved: unknown;
        try {
            saved = JSON.parse(fs.readFileSync(this.file, "utf8"));
        } catch {
            // The parser's own message can quote the file
            throw new Error(`${this.file} is not valid JSON`);
        }
        return new Map(
            Object.entries(saved ?? {}).filter((e): e is [string, string] => typeof e[1] === "string"),
        );
    }

    private write(secrets: Map<string, string>): void {
        fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
        writePrivate(this.file, `${JSON.stringify(Object.fromEntries(secrets), null, 2)}\n`);
    }
}
