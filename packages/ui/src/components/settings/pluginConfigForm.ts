import type { FormValue } from "@octo/agent-client";
import { parseSchema, type NormalForm } from "../../lib/schemaForm/schema";

export type PreparedPluginConfigForm =
  | {
      ok: true;
      form: NormalForm;
      stringArrayFields: ReadonlySet<string>;
      baseConfig: Record<string, unknown>;
    }
  | {
      ok: false;
      reason: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFreeformStringArrayProperty(prop: Record<string, unknown>): boolean {
  if (prop.type !== "array" || !isRecord(prop.items)) return false;
  if (prop.items.enum !== undefined || prop.items.anyOf !== undefined) return false;
  return prop.items.type === "string" || prop.items.type === undefined;
}

function stringListValue(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((item): item is string => typeof item === "string");
}

/**
 * Adapts a plugin's JSON Schema `configSchema` + saved `config` into an Octo `NormalForm`
 * compatible with `SchemaForm`, converting free-form `string[]` array properties into
 * newline-delimited multiline text fields.
 */
export function preparePluginConfigForm(rawSchema: Record<string, unknown> | undefined, currentConfig: Record<string, unknown>): PreparedPluginConfigForm {
  if (!rawSchema || !isRecord(rawSchema) || !isRecord(rawSchema.properties)) {
    return { ok: false, reason: "No JSON object schema properties are available." };
  }

  const nextProps: Record<string, unknown> = {};
  const stringArrayFields = new Set<string>();

  for (const [id, rawProp] of Object.entries(rawSchema.properties)) {
    if (!isRecord(rawProp)) {
      return { ok: false, reason: `Property "${id}" must be an object.` };
    }
    const prop = { ...rawProp };
    const hasSaved = Object.prototype.hasOwnProperty.call(currentConfig, id);
    const saved = hasSaved ? currentConfig[id] : undefined;

    if (isFreeformStringArrayProperty(prop)) {
      stringArrayFields.add(id);
      const list = stringListValue(saved) ?? stringListValue(prop.default) ?? [];
      const existingOcto = isRecord(prop["x-octo"]) ? prop["x-octo"] : {};
      nextProps[id] = {
        ...(typeof prop.title === "string" ? { title: prop.title } : {}),
        ...(typeof prop.description === "string" ? { description: prop.description } : {}),
        type: "string",
        default: list.join("\n"),
        "x-octo": {
          ...existingOcto,
          multiline: true,
          ...(typeof existingOcto.placeholder === "string" ? {} : { placeholder: "One item per line" }),
        },
      };
      continue;
    }

    if (hasSaved && saved !== undefined && prop.format !== "password") {
      if (prop.type === "boolean" && typeof saved === "boolean") {
        prop.default = saved;
      } else if ((prop.type === "number" || prop.type === "integer") && typeof saved === "number" && Number.isFinite(saved)) {
        prop.default = saved;
      } else if (prop.type === "string" && typeof saved === "string") {
        prop.default = saved;
      } else if (prop.type === "array" && Array.isArray(saved)) {
        prop.default = saved.filter((item): item is string => typeof item === "string");
      }
    }

    nextProps[id] = prop;
  }

  const rawProps = rawSchema.properties;
  const filteredRequired = Array.isArray(rawSchema.required)
    ? rawSchema.required.filter((id): id is string => {
        if (typeof id !== "string") return false;
        if (!stringArrayFields.has(id)) return true;
        const orig = rawProps[id];
        return isRecord(orig) && typeof orig.minItems === "number" && orig.minItems >= 1;
      })
    : undefined;

  const normalized: Record<string, unknown> = {
    type: "object",
    properties: nextProps,
    ...(filteredRequired && filteredRequired.length > 0 ? { required: filteredRequired } : {}),
    ...(isRecord(rawSchema["x-octo"]) ? { "x-octo": rawSchema["x-octo"] } : {}),
  };

  const parsed = parseSchema(normalized, "block");
  if (!parsed.ok) {
    return parsed;
  }

  return {
    ok: true,
    form: parsed.form,
    stringArrayFields,
    baseConfig: { ...currentConfig },
  };
}

/** Converts submitted `SchemaForm` values back into a plugin configuration payload. */
export function buildPluginConfigPayload(
  prepared: Extract<PreparedPluginConfigForm, { ok: true }>,
  values: Readonly<Record<string, FormValue>>,
): Record<string, unknown> {
  const updates: Record<string, unknown> = {};
  const removed = new Set<string>();

  for (const field of prepared.form.fields) {
    const id = field.id;
    if (prepared.stringArrayFields.has(id)) {
      const raw = values[id];
      updates[id] =
        typeof raw === "string"
          ? raw
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line.length > 0)
          : [];
      continue;
    }

    if (Object.prototype.hasOwnProperty.call(values, id)) {
      updates[id] = values[id];
    } else if (field.prop.type === "array") {
      updates[id] = [];
    } else if (field.prop.type === "string" && !field.secret && !field.choices) {
      updates[id] = "";
    } else {
      removed.add(id);
    }
  }

  const kept = Object.fromEntries(Object.entries(prepared.baseConfig).filter(([key]) => !removed.has(key)));
  return { ...kept, ...updates };
}
