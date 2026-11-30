import { parseHex, toHex } from "../../shared/color.js";
import type { OpInput } from "../../shared/ops.js";
import { BridgeError } from "../../shared/protocol.js";
import { requireNode, summarize } from "./read.js";

async function requireCollection(id: string) {
  const collection = await figma.variables.getVariableCollectionByIdAsync(id);
  if (!collection) throw new BridgeError("NODE_NOT_FOUND", `no variable collection with id ${id}`);
  return collection;
}

async function requireVariable(id: string) {
  const variable = await figma.variables.getVariableByIdAsync(id);
  if (!variable) throw new BridgeError("NODE_NOT_FOUND", `no variable with id ${id}`);
  return variable;
}

function valueOut(value: VariableValue): unknown {
  if (typeof value !== "object") return value;
  if ("type" in value && value.type === "VARIABLE_ALIAS") return { alias: value.id };
  if ("r" in value) return toHex(value as RGBA);
  return value;
}

export async function listVariables(input: OpInput<"list_variables">) {
  const filter = input.collection?.toLowerCase();
  const collections = (await figma.variables.getLocalVariableCollectionsAsync()).filter(
    (c) => !filter || c.name.toLowerCase().includes(filter),
  );
  return {
    collections: await Promise.all(
      collections.map(async (c) => {
        const modeName = new Map(c.modes.map((m) => [m.modeId, m.name]));
        const variables = await Promise.all(c.variableIds.map((id) => figma.variables.getVariableByIdAsync(id)));
        return {
          id: c.id,
          name: c.name,
          modes: c.modes.map((m) => m.name),
          variables: variables
            .filter((v): v is Variable => v !== null)
            .map((v) => ({
              id: v.id,
              name: v.name,
              type: v.resolvedType,
              values: Object.fromEntries(
                Object.entries(v.valuesByMode).map(([modeId, value]) => [
                  modeName.get(modeId) ?? modeId,
                  valueOut(value),
                ]),
              ),
            })),
        };
      }),
    ),
  };
}

/** Figma does not expose a plan limit error code; its message mentions the mode limit. */
function isModeLimit(err: unknown) {
  return err instanceof Error && /limit|upgrade|plan/i.test(err.message);
}

export async function createVariableCollection(input: OpInput<"create_variable_collection">) {
  const collection = figma.variables.createVariableCollection(input.name);
  collection.renameMode(collection.defaultModeId, input.modes[0]);
  // The collection exists either way, so a plan limit is reported as a warning: failing here would hide its id
  // from later batch operations.
  const droppedModes: string[] = [];
  let limit = "";
  for (const mode of input.modes.slice(1)) {
    if (limit) {
      droppedModes.push(mode);
      continue;
    }
    try {
      collection.addMode(mode);
    } catch (err) {
      if (!isModeLimit(err)) throw err;
      limit = (err as Error).message;
      droppedModes.push(mode);
    }
  }
  return {
    id: collection.id,
    name: collection.name,
    modes: collection.modes.map((m) => m.name),
    ...(droppedModes.length && {
      droppedModes,
      warning: `PLAN_LIMIT: this Figma plan allows no more modes (Starter allows one); use one collection per theme. Figma said: ${limit}`,
    }),
  };
}

function toValue(
  type: OpInput<"create_variable">["type"],
  value: string | number | boolean,
  mode: string,
): VariableValue {
  const fail = (expected: string): never => {
    throw new BridgeError(
      "INVALID_INPUT",
      `mode "${mode}": a ${type} variable needs ${expected}, got ${JSON.stringify(value)}`,
    );
  };
  switch (type) {
    case "COLOR":
      if (typeof value !== "string") return fail("a hex color");
      try {
        return parseHex(value);
      } catch {
        return fail("a hex color");
      }
    case "FLOAT":
      return typeof value === "number" ? value : fail("a number");
    case "BOOLEAN":
      return typeof value === "boolean" ? value : fail("true or false");
    case "STRING":
      return typeof value === "string" ? value : fail("a string");
  }
}

export async function createVariable(input: OpInput<"create_variable">) {
  const collection = await requireCollection(input.collectionId);
  const modes = new Map(collection.modes.map((m) => [m.name, m.modeId]));
  const skippedModes = Object.keys(input.values).filter((name) => !modes.has(name));
  if (skippedModes.length === Object.keys(input.values).length) {
    throw new BridgeError(
      "INVALID_INPUT",
      `none of the modes ${skippedModes.join(", ")} exist; modes: ${[...modes.keys()].join(", ")}`,
    );
  }
  // Skipped rather than rejected: a collection capped by PLAN_LIMIT still gets the values of the modes it has.
  const values = Object.entries(input.values)
    .filter(([mode]) => modes.has(mode))
    .map(([mode, value]) => [modes.get(mode)!, toValue(input.type, value, mode)] as const);
  const variable = figma.variables.createVariable(input.name, collection, input.type);
  for (const [modeId, value] of values) variable.setValueForMode(modeId, value);
  return {
    id: variable.id,
    name: variable.name,
    type: variable.resolvedType,
    ...(skippedModes.length && { skippedModes }),
  };
}

/**
 * Binds one fill or stroke colour to a variable. A bound paint always renders at the variable's own alpha, so a
 * colour used at 40% would turn solid: on a single-paint leaf (a backdrop, a tint) that opacity moves to the layer;
 * anywhere else the paint stays unbound. Returns whether it was bound.
 */
export function bindPaintColor(
  node: SceneNode & MinimalFillsMixin & MinimalStrokesMixin,
  field: "fills" | "strokes",
  index: number,
  variable: Variable,
): boolean {
  const paints = node[field];
  if (!Array.isArray(paints) || paints[index]?.type !== "SOLID") return false;
  const paint = paints[index] as SolidPaint;
  const opacity = paint.opacity ?? 1;
  if (opacity < 1) {
    const leaf = !("children" in node) && paints.length === 1 && field === "fills" && !node.strokes.length;
    if (!leaf || !("opacity" in node)) return false;
    node.opacity *= opacity;
  }
  const next = [...paints];
  next[index] = figma.variables.setBoundVariableForPaint({ ...paint, opacity: 1 }, "color", variable);
  if (field === "fills") node.fills = next;
  else node.strokes = next;
  return true;
}

export async function bindVariable(input: OpInput<"bind_variable">) {
  const node = await requireNode(input.id);
  const variable = await requireVariable(input.variableId);
  if (input.field === "fills" || input.field === "strokes") {
    if (!(input.field in node)) throw new BridgeError("INVALID_INPUT", `${node.type} has no ${input.field}`);
    const target = node as SceneNode & MinimalFillsMixin & MinimalStrokesMixin;
    const paints = input.field === "fills" ? target.fills : target.strokes;
    if (!Array.isArray(paints) || paints[input.index]?.type !== "SOLID") {
      throw new BridgeError(
        "INVALID_INPUT",
        `${input.field}[${input.index}] must be a solid paint to bind a color variable`,
      );
    }
    if (!bindPaintColor(target, input.field, input.index, variable)) {
      throw new BridgeError(
        "INVALID_INPUT",
        `${input.field}[${input.index}] is semi-transparent on a layer with children or other paints; a bound colour ` +
          "would render opaque, so it stays unbound",
      );
    }
  } else {
    if (!(input.field in node)) throw new BridgeError("INVALID_INPUT", `${node.type} has no ${input.field}`);
    node.setBoundVariable(input.field, variable);
  }
  return { ...summarize(node), bound: { field: input.field, variable: variable.name } };
}
