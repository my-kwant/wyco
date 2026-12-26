import type { JsonSchema } from "@wyco/core";
import Ajv, { type ValidateFunction } from "ajv";

export interface ValidationResult {
    ok: boolean;
    errors: string[];
}

const AjvCtor = Ajv as unknown as new (opts?: Record<string, unknown>) => {
    compile(schema: Record<string, unknown>): ValidateFunction;
};

/**
 * JSON Schema validator for capability inputs (base schema + every set of input_constraints)
 * and watcher component outputs (`output_schema`, strict by default).
 */
export class SchemaValidator {
    private readonly ajv = new AjvCtor({
        allErrors: true,
        strict: false,
    });
    private readonly cache = new Map<string, ValidateFunction>();

    validate(schema: JsonSchema, data: unknown): ValidationResult {
        const key = JSON.stringify(schema);
        let validateFn = this.cache.get(key);
        if (!validateFn) {
            validateFn = this.ajv.compile(schema);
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
