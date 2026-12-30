import type { JsonSchema } from "@wyco/core";
import { z } from "zod";

type ZodDef = Record<string, unknown> & {
    typeName?: string;
    description?: string;
};

function getDef(schema: z.ZodTypeAny): ZodDef {
    return (schema as unknown as { _def: ZodDef })._def;
}

function attachDescription(target: JsonSchema, schema: z.ZodTypeAny): JsonSchema {
    const desc = schema.description ?? getDef(schema).description;
    if (typeof desc === "string" && desc.length > 0 && !target.description) {
        target.description = desc;
    }
    return target;
}

/** JSON has no `undefined`, so an output that isn't there is sent as null. */
export function outputSchemaOf(output: z.ZodTypeAny): JsonSchema {
    const isOptional = getDef(output).typeName === "ZodOptional";
    return zodToJsonSchema(isOptional ? output.nullable() : output, "output");
}

/**
 * Converts a Zod v3 schema to JSON Schema while faithfully preserving `.describe()`,
 * numeric bounds (`.min`, `.max`, `.gt`, `.lt`, `.int`, `.multipleOf`), string bounds
 * (`.min`, `.max`, `.regex`, `.email`, `.url`, `.uuid`, `.datetime`), array bounds,
 * enums/literals, unions, and `.default(...)`.
 */
export function zodToJsonSchema(schema: z.ZodTypeAny, side: "input" | "output"): JsonSchema {
    const def = getDef(schema);
    const typeName = def.typeName;

    switch (typeName) {
        case "ZodOptional": {
            const inner = zodToJsonSchema(def.innerType as z.ZodTypeAny, side);
            return attachDescription(inner, schema);
        }

        case "ZodDefault": {
            const inner = zodToJsonSchema(def.innerType as z.ZodTypeAny, side);
            const defaultFn = def.defaultValue as () => unknown;
            inner.default = defaultFn();
            return attachDescription(inner, schema);
        }

        case "ZodNullable": {
            const inner = zodToJsonSchema(def.innerType as z.ZodTypeAny, side);
            const result: JsonSchema =
                typeof inner.type === "string" && !inner.enum
                    ? { ...inner, type: [inner.type, "null"] }
                    : { anyOf: [inner, { type: "null" }] };
            return attachDescription(result, schema);
        }

        case "ZodEffects": {
            // Its result can be of any type, and only the source's code knows which
            if (side === "output" && (def.effect as { type: string }).type === "transform") {
                return attachDescription({}, schema);
            }
            const inner = zodToJsonSchema(def.schema as z.ZodTypeAny, side);
            return attachDescription(inner, schema);
        }

        case "ZodString": {
            const out: JsonSchema = { type: "string" };
            const checks = (def.checks as Array<Record<string, unknown>>) ?? [];
            for (const c of checks) {
                switch (c.kind) {
                    case "min":
                        out.minLength = c.value;
                        break;
                    case "max":
                        out.maxLength = c.value;
                        break;
                    case "length":
                        out.minLength = c.value;
                        out.maxLength = c.value;
                        break;
                    case "regex":
                        if (c.regex instanceof RegExp) {
                            out.pattern = c.regex.source;
                        }
                        break;
                    case "email":
                        out.format = "email";
                        break;
                    case "url":
                        out.format = "uri";
                        break;
                    case "uuid":
                        out.format = "uuid";
                        break;
                    case "datetime":
                        out.format = "date-time";
                        break;
                }
            }
            return attachDescription(out, schema);
        }

        case "ZodNumber": {
            const out: JsonSchema = { type: "number" };
            const checks = (def.checks as Array<Record<string, unknown>>) ?? [];
            for (const c of checks) {
                switch (c.kind) {
                    case "int":
                        out.type = "integer";
                        break;
                    case "min":
                        if (c.inclusive === false) {
                            out.exclusiveMinimum = c.value;
                        } else {
                            out.minimum = c.value;
                        }
                        break;
                    case "max":
                        if (c.inclusive === false) {
                            out.exclusiveMaximum = c.value;
                        } else {
                            out.maximum = c.value;
                        }
                        break;
                    case "multipleOf":
                        out.multipleOf = c.value;
                        break;
                }
            }
            return attachDescription(out, schema);
        }

        case "ZodBoolean":
            return attachDescription({ type: "boolean" }, schema);

        case "ZodNull":
            return attachDescription({ type: "null" }, schema);

        case "ZodLiteral":
            return attachDescription({ const: def.value }, schema);

        case "ZodEnum":
            return attachDescription(
                { type: "string", enum: [...(def.values as string[])] },
                schema,
            );

        case "ZodNativeEnum": {
            const values = Object.values(def.values as Record<string, unknown>);
            return attachDescription({ enum: values }, schema);
        }

        case "ZodArray": {
            const out: JsonSchema = {
                type: "array",
                items: zodToJsonSchema(def.type as z.ZodTypeAny, side),
            };
            const minLength = def.minLength as { value: number } | null | undefined;
            const maxLength = def.maxLength as { value: number } | null | undefined;
            const exactLength = def.exactLength as { value: number } | null | undefined;
            if (minLength) {
                out.minItems = minLength.value;
            }
            if (maxLength) {
                out.maxItems = maxLength.value;
            }
            if (exactLength) {
                out.minItems = exactLength.value;
                out.maxItems = exactLength.value;
            }
            return attachDescription(out, schema);
        }

        case "ZodObject": {
            const shapeFn = def.shape as () => Record<string, z.ZodTypeAny>;
            const shape = shapeFn();
            const properties: Record<string, JsonSchema> = {};
            const required: string[] = [];

            for (const [key, propSchema] of Object.entries(shape)) {
                properties[key] = zodToJsonSchema(propSchema, side);
                const propTypeName = getDef(propSchema).typeName;
                if (propTypeName !== "ZodOptional" && propTypeName !== "ZodDefault") {
                    required.push(key);
                }
            }

            const out: JsonSchema = {
                type: "object",
                properties,
            };
            if (required.length > 0) {
                out.required = required;
            }
            if (def.unknownKeys === "strict") {
                out.additionalProperties = false;
            }
            return attachDescription(out, schema);
        }

        case "ZodRecord": {
            const out: JsonSchema = {
                type: "object",
                additionalProperties: zodToJsonSchema(def.valueType as z.ZodTypeAny, side),
            };
            return attachDescription(out, schema);
        }

        case "ZodUnion":
        case "ZodDiscriminatedUnion": {
            const options = [...(def.options as Iterable<z.ZodTypeAny>)];
            return attachDescription(
                { anyOf: options.map((opt) => zodToJsonSchema(opt, side)) },
                schema,
            );
        }

        case "ZodUnknown":
        case "ZodAny":
        default:
            return attachDescription({}, schema);
    }
}
