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
 * JSON Schema validator for capability inputs (base schema + user input_constraints)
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
     * Validates an invocation input against BOTH the capability's base `input_schema`
     * and an optional user/manifest `input_constraints` narrowing overlay.
     */
    validateInput(
        baseInputSchema: JsonSchema,
        input: unknown,
        inputConstraints?: JsonSchema,
    ): ValidationResult {
        const baseRes = this.validate(baseInputSchema, input);
        if (!inputConstraints) {
            return baseRes;
        }
        const constraintRes = this.validate(inputConstraints, input);
        if (baseRes.ok && constraintRes.ok) {
            return { ok: true, errors: [] };
        }
        return {
            ok: false,
            errors: [
                ...baseRes.errors,
                ...constraintRes.errors.map((e) => `[constraint] ${e}`),
            ],
        };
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
