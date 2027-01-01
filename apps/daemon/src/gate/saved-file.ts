import fs from "node:fs";
import type { ZodType, ZodTypeDef } from "zod";

/** A JSON file with something that the user decided, so that it still holds after a restart. */
export class SavedFile<T> {
    constructor(
        /** Without a path, nothing is saved. */
        private readonly path: string | undefined,
        private readonly schema: ZodType<T, ZodTypeDef, unknown>,
        /** What is lost if the file can't be read, for the message about it. */
        private readonly content: string,
    ) {}

    /** Undefined if nothing was saved, or if it can't be read. */
    read(): T | undefined {
        if (!this.path || !fs.existsSync(this.path)) {
            return undefined;
        }
        try {
            return this.schema.parse(JSON.parse(fs.readFileSync(this.path, "utf8")));
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            console.error(`wyco: ${this.path} can't be read, so ${this.content} is lost: ${reason}`);
            return undefined;
        }
    }

    write(value: T): void {
        if (this.path) {
            const draft = `${this.path}.tmp`;
            fs.writeFileSync(draft, `${JSON.stringify(value, null, 2)}\n`, "utf8");
            fs.renameSync(draft, this.path);
        }
    }
}
