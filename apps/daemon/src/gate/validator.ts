import type { JsonSchema } from "@wyco/core";
import Ajv, { type ValidateFunction } from "ajv";
import Ajv2019 from "ajv/dist/2019.js";
import Ajv2020 from "ajv/dist/2020.js";
import { isPlainObject } from "./projector.js";

export interface ValidationResult {
    ok: boolean;
    errors: string[];
}

interface Compiler {
    compile(schema: Record<string, unknown>): ValidateFunction;
}

function compiler(ajv: unknown): Compiler {
    const AjvCtor = ajv as new (opts: Record<string, unknown>) => Compiler;
    // Without ownProperties, every object seems to have a field called "constructor"
    return new AjvCtor({ allErrors: true, strict: false, ownProperties: true });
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

/**
 * What every call needs but a set of limits forbids, such as "from" or "range.from", because it allows
 * no other fields than its own. No call could then meet both.
 */
export function neededButForbidden(input: JsonSchema, limits: JsonSchema): string[] {
    const { properties: listed = {}, additionalProperties, patternProperties } = limits;
    const isClosed = additionalProperties === false && patternProperties === undefined;
    if (!Array.isArray(input.required) || !isPlainObject(listed)) {
        return [];
    }

    return input.required.map(String).flatMap((name) => {
        if (!Object.hasOwn(listed, name)) {
            return isClosed ? [name] : [];
        }
        const needed = isPlainObject(input.properties) ? input.properties[name] : undefined;
        const limited = listed[name];
        return isPlainObject(needed) && isPlainObject(limited)
            ? neededButForbidden(needed, limited).map((inner) => `${name}.${inner}`)
            : [];
    });
}

const JSON_TYPES = new Set<unknown>(["array", "boolean", "integer", "null", "number", "object", "string"]);

/** Whether `type` in a schema allows a value of this type. A name that JSON Schema doesn't have allows any. */
function allows(type: unknown, valueType: string): boolean {
    // An app's own types don't tell integers from other numbers either
    const isNumber = type === "integer" && valueType === "number";
    return type === valueType || isNumber || !JSON_TYPES.has(type);
}

/**
 * Where a source's answer has another type than its schema says, such as ".items[].price is string,
 * not number". It names fields as tiers do, and never quotes the answer. Null if it fits.
 *
 * Only the type of what is there counts. Sources leave out what is empty, and add fields and choices
 * later, so refusing an answer for that would break apps that work. Whatever isn't read here allows
 * everything, so a source with a faulty schema can still be used.
 */
export function misfit(value: unknown, schema: unknown): string | null {
    if (!isPlainObject(schema) || value === null || value === undefined) {
        return null;
    }

    const valueType = Array.isArray(value) ? "array" : typeof value;
    const types: unknown[] = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => allows(type, valueType))) {
        return ` is ${valueType}, not ${types.join(" or ")}`;
    }

    for (const options of [schema.anyOf, schema.oneOf]) {
        const found = Array.isArray(options) ? misfitOfAll(value, options) : null;
        if (found) {
            return found;
        }
    }

    if (Array.isArray(value)) {
        // The first items of a tuple have forms of their own
        const items = schema.prefixItems ? undefined : schema.items;
        for (const item of value) {
            const found = misfit(item, items);
            if (found) {
                return `[]${found}`;
            }
        }
    } else if (isPlainObject(value)) {
        const named = isPlainObject(schema.properties) ? schema.properties : {};
        const others = schema.patternProperties ? undefined : schema.additionalProperties;
        for (const [key, part] of Object.entries(value)) {
            const isNamed = Object.hasOwn(named, key);
            const found = misfit(part, isNamed ? named[key] : others);
            if (found) {
                // Any other key is part of the answer, such as a person's address
                return `${isNamed ? `.${key}` : ".*"}${found}`;
            }
        }
    }
    return null;
}

/** Null if the value fits one of the options. Stops there: options within options add up quickly. */
function misfitOfAll(value: unknown, options: unknown[]): string | null {
    let first: string | null = null;
    for (const option of options) {
        const found = misfit(value, option);
        if (!found) {
            return null;
        }
        first ??= found;
    }
    return first;
}
