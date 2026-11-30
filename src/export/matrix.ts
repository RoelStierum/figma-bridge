export type ArgValue = string | number | boolean;

/** The parts of a Storybook argType the matrix reads. */
export interface ArgType {
  control?: false | string | { type?: string; disable?: boolean };
  options?: readonly unknown[];
  type?: string | { name?: string; value?: unknown };
  table?: { disable?: boolean };
}

export interface Dimension {
  name: string;
  values: ArgValue[];
}

export interface MatrixPlan {
  /** Dimensions that vary, in argTypes order. */
  dims: Dimension[];
  /** Dimensions left at the story's own value because the product would exceed the cap. */
  pinned: string[];
  combos: Record<string, ArgValue>[];
}

export const DEFAULT_CAP = 32;

const CHOICE_CONTROLS = new Set(["select", "radio", "inline-radio"]);

function controlType(argType: ArgType): string | undefined {
  const { control } = argType;
  if (control === false) return undefined;
  if (typeof control === "string") return control;
  if (control?.disable) return undefined;
  return control?.type;
}

const isScalar = (v: unknown): v is ArgValue => ["string", "number", "boolean"].includes(typeof v);

/** The select/radio and boolean argTypes, with the values each can take. */
export function dimensions(argTypes: Record<string, ArgType>): Dimension[] {
  const out: Dimension[] = [];
  for (const [name, argType] of Object.entries(argTypes)) {
    if (argType.table?.disable) continue;
    const control = controlType(argType);
    const typeName = typeof argType.type === "string" ? argType.type : argType.type?.name;
    let values: ArgValue[] = [];
    if (control === "boolean" || (control === undefined && typeName === "boolean" && argType.control !== false)) {
      values = [false, true];
    } else if (control && CHOICE_CONTROLS.has(control)) {
      const enumValues = typeof argType.type === "object" ? argType.type.value : undefined;
      const options = argType.options ?? (Array.isArray(enumValues) ? enumValues : []);
      values = [...new Set(options.filter(isScalar))];
    }
    if (values.length >= 2) out.push({ name, values });
  }
  return out;
}

export function cartesian(dims: Dimension[]): Record<string, ArgValue>[] {
  return dims.reduce<Record<string, ArgValue>[]>(
    (combos, dim) => combos.flatMap((combo) => dim.values.map((value) => ({ ...combo, [dim.name]: value }))),
    [{}],
  );
}

/**
 * Varies as many dimensions as fit under `cap` combinations, smallest first, and pins the rest at the
 * story's value. Returns null when not even one dimension fits (or there are none): one variant per story.
 */
export function planMatrix(argTypes: Record<string, ArgType>, cap = DEFAULT_CAP): MatrixPlan | null {
  const all = dimensions(argTypes);
  const bySize = [...all].sort((a, b) => a.values.length - b.values.length);
  const chosen = new Set<string>();
  let product = 1;
  for (const dim of bySize) {
    if (product * dim.values.length > cap) continue;
    product *= dim.values.length;
    chosen.add(dim.name);
  }
  if (!chosen.size) return null;
  const dims = all.filter((d) => chosen.has(d.name));
  return { dims, pinned: all.filter((d) => !chosen.has(d.name)).map((d) => d.name), combos: cartesian(dims) };
}

/** Figma variant properties: every value as a string. */
export function variantProps(combo: Record<string, ArgValue>): Record<string, string> {
  return Object.fromEntries(Object.entries(combo).map(([k, v]) => [k, String(v)]));
}

/** A value for `dim` that differs from `current`, to check whether a story reacts to its args. */
export function otherValue(dim: Dimension, current: unknown): ArgValue {
  return dim.values.find((v) => v !== current) ?? dim.values[0];
}
