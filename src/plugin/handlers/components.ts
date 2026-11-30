import { resolveProperties, variantName } from "../../shared/components.js";
import type { OpInput } from "../../shared/ops.js";
import { BridgeError } from "../../shared/protocol.js";
import { applyAutoLayout, applyRadius, applyShape, place } from "./nodes.js";
import { requireContainer, requireNode, summarize } from "./read.js";

function invalid(err: unknown): never {
  throw new BridgeError("INVALID_INPUT", err instanceof Error ? err.message : String(err));
}

async function requireOfType<T extends SceneNode["type"]>(id: string, ...types: T[]) {
  const node = await requireNode(id);
  if (!types.includes(node.type as T)) {
    throw new BridgeError("INVALID_INPUT", `${id} is a ${node.type}, expected ${types.join(" or ")}`);
  }
  return node as Extract<SceneNode, { type: T }>;
}

function describeProperties(definitions: ComponentPropertyDefinitions) {
  return Object.fromEntries(
    Object.entries(definitions).map(([key, d]) => [
      key,
      { type: d.type, default: d.defaultValue, ...(d.variantOptions ? { options: d.variantOptions } : {}) },
    ]),
  );
}

/** Variants are listed under their set; reading their own property definitions throws in Figma. */
export async function listLocalComponents(input: OpInput<"list_local_components">) {
  if (input.scope === "document") await figma.loadAllPagesAsync();
  const pages = input.scope === "document" ? figma.root.children : [figma.currentPage];
  const name = input.name?.toLowerCase();
  const out: Record<string, unknown>[] = [];
  for (const page of pages) {
    const nodes = page.findAllWithCriteria({ types: ["COMPONENT_SET", "COMPONENT"] });
    for (const node of nodes) {
      if (node.type === "COMPONENT" && node.parent?.type === "COMPONENT_SET") continue;
      if (name && !node.name.toLowerCase().includes(name)) continue;
      out.push({
        ...summarize(node),
        page: page.name,
        properties: describeProperties(node.componentPropertyDefinitions),
        ...(node.type === "COMPONENT_SET"
          ? {
              variants: node.children.map((v) => ({
                id: v.id,
                name: v.name,
                props: (v as ComponentNode).variantProperties,
              })),
            }
          : {}),
      });
    }
  }
  return { components: out };
}

export async function createComponent(input: OpInput<"create_component">) {
  if (input.fromNode) {
    const source = await requireNode(input.fromNode);
    const component = figma.createComponentFromNode(source);
    if (input.name) component.name = input.name;
    return summarize(component);
  }
  const component = figma.createComponent();
  applyShape(component, { ...input, width: input.width!, height: input.height! });
  if (input.cornerRadius !== undefined) applyRadius(component, input.cornerRadius);
  await place(component, input);
  if (input.autoLayout) applyAutoLayout(component, input.autoLayout);
  return summarize(component);
}

export async function combineAsVariants(input: OpInput<"combine_as_variants">) {
  const components = await Promise.all(input.ids.map((id) => requireOfType(id, "COMPONENT")));
  input.variantProps?.forEach((props, i) => {
    try {
      components[i].name = variantName(props);
    } catch (err) {
      invalid(err);
    }
  });
  const parent = input.parent
    ? await requireContainer(input.parent)
    : ((components[0].parent as (BaseNode & ChildrenMixin) | null) ?? figma.currentPage);
  const set = figma.combineAsVariants(components, parent);
  if (input.name) set.name = input.name;
  return { ...summarize(set), properties: describeProperties(set.componentPropertyDefinitions) };
}

const BINDING_FIELD = { BOOLEAN: "visible", TEXT: "characters", INSTANCE_SWAP: "mainComponent" } as const;

export async function addComponentProperty(input: OpInput<"add_component_property">) {
  const owner = await requireOfType(input.id, "COMPONENT", "COMPONENT_SET");
  if (owner.type === "COMPONENT" && owner.parent?.type === "COMPONENT_SET") {
    throw new BridgeError("INVALID_INPUT", "add properties to the component set, not to one of its variants");
  }
  if (input.type === "VARIANT" && owner.type !== "COMPONENT_SET") {
    throw new BridgeError("INVALID_INPUT", "VARIANT properties only exist on component sets");
  }
  if (input.type === "BOOLEAN" && typeof input.defaultValue !== "boolean") {
    throw new BridgeError("INVALID_INPUT", "a BOOLEAN property needs a true/false defaultValue");
  }
  const key = owner.addComponentProperty(input.name, input.type, input.defaultValue);
  if (input.bindTo) {
    if (input.type === "VARIANT")
      throw new BridgeError("INVALID_INPUT", "VARIANT properties cannot be bound to a layer");
    const layer = await requireNode(input.bindTo);
    layer.componentPropertyReferences = { ...layer.componentPropertyReferences, [BINDING_FIELD[input.type]]: key };
  }
  return { ...summarize(owner), key };
}

function matches(variant: ComponentNode, wanted: Record<string, string>) {
  const props = variant.variantProperties ?? {};
  return Object.entries(wanted).every(([k, v]) => props[k] === v);
}

export async function createInstance(input: OpInput<"create_instance">) {
  const source = await requireOfType(input.componentId, "COMPONENT", "COMPONENT_SET");
  let component: ComponentNode;
  if (source.type === "COMPONENT_SET") {
    const variants = source.children as ComponentNode[];
    const found = input.variant ? variants.find((v) => matches(v, input.variant!)) : source.defaultVariant;
    if (!found) {
      throw new BridgeError(
        "INVALID_INPUT",
        `no variant matches ${JSON.stringify(input.variant)}; variants: ${variants.map((v) => v.name).join(" | ")}`,
      );
    }
    component = found;
  } else component = source;
  const instance = component.createInstance();
  await place(instance, input);
  return { ...summarize(instance), mainComponent: component.id };
}

export async function setInstanceProperties(input: OpInput<"set_instance_properties">) {
  const instance = await requireOfType(input.id, "INSTANCE");
  let properties: Record<string, string | boolean>;
  try {
    properties = resolveProperties(instance.componentProperties, input.properties);
  } catch (err) {
    invalid(err);
  }
  instance.setProperties(properties);
  return {
    ...summarize(instance),
    properties: Object.fromEntries(Object.entries(instance.componentProperties).map(([k, p]) => [k, p.value])),
  };
}
