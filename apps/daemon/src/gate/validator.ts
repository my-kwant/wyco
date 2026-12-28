import type { JsonSchema } from "@wyco/core";
import Ajv, { type ValidateFunction } from "ajv";
import Ajv2019 from "ajv/dist/2019.js";
import Ajv2020 from "ajv/dist/2020.js";

export interface ValidationResult {
    ok: boolean;
    errors: string[];
}

interface Compiler {
    compile(schema: Record<string, unknown>): ValidateFunction;
}

function compiler(ajv: unknown): Compiler {
    const AjvCtor = ajv as new (opts: Record<string, unknown>) => Compiler;
    return new AjvCtor({ allErrors: true, strict: false });
}

/**
 * JSON Schema validator for capability inputs (base schema + every set of input_constraints)
 * and watcher component outputs (`output_schema`, strict by default).
 */
export class SchemaValidator {
    private readonly draft07 = compiler(Ajv);
    /** Sources choose the version of JSON Schema that they write, and name it in `$schema`. */
    private readonly newer = new Map([
        ["https://json-schema.org/draft/2019-09/schema", compiler(Ajv2019)],
        ["https://json-schema.org/draft/2020-12/schema", compiler(Ajv2020)],
    ]);
    private readonly cache = new Map<string, ValidateFunction>();

    validate(schema: JsonSchema, data: unknown): ValidationResult {
        const key = JSON.stringify(schema);
        let validateFn = this.cache.get(key);
        if (!validateFn) {
            const version = String(schema.$schema ?? "").replace(/#$/, "");
            validateFn = (this.newer.get(version) ?? this.draft07).compile(schema);
            this.cache.set(key, validateFn);
        }

        const ok = Boolean(validateFn(data));
        if (ok) {
            return { ok: true, errors: [] };
        }

        const errors = (validateFn.errors ?? []).map((err) => {
            const loc = err.instancePath && err.instancePath.length > 0 ? err.instancePath : "<root>";
            return `${loc}: ${err.message ?? "validation failed"}`;
        });
        return { ok: false, errors };
    }

    /**
     * Validates an input against the capability's own schema and against each set of limits by
     * itself: the user's from `wyco.yaml`, and the app's from its manifest. Merging them first
     * would let one replace the other.
     */
    validateInput(
        baseInputSchema: JsonSchema,
        input: unknown,
        ...limits: (JsonSchema | undefined)[]
    ): ValidationResult {
        const { errors } = this.validate(baseInputSchema, input);

        for (const limit of limits) {
            if (limit) {
                errors.push(...this.validate(limit, input).errors.map((e) => `[constraint] ${e}`));
            }
        }

        return { ok: errors.length === 0, errors };
    }

    /**
     * Validates a watcher's `emit` payload against `output_schema`.
     * Enforces `additionalProperties: false` when not explicitly set on an object root.
     */
    validateWatcherOutput(outputSchema: JsonSchema, data: unknown): ValidationResult {
        const strictSchema: JsonSchema =
            outputSchema.type === "object" && !("additionalProperties" in outputSchema)
                ? { ...outputSchema, additionalProperties: false }
                : outputSchema;
        return this.validate(strictSchema, data);
    }
}
