import { parseHex } from "../../shared/color.js";
import { variantName } from "../../shared/components.js";
import type { Layer } from "../../shared/ops.js";
import {
  gridLayout,
  planSync,
  tokenIndex,
  type ExistingVariant,
  type SyncComponent,
  type SyncInput,
  type SyncPayload,
  type SyncVariant,
} from "../../shared/sync.js";
import type { OpContext } from "../messages.js";
import { buildInto, imageStore, newBuild, type Build, type ImageStore } from "./layer-tree.js";
import { loadFont } from "./nodes.js";

const KEY = {
  title: "sb:title",
  storyId: "sb:storyId",
  variant: "sb:variantKey",
  hash: "sb:hash",
  category: "sb:category",
  label: "sb:label",
  token: "sb:token",
};
const COLLECTION = "Storybook tokens";
const GAP = 48;
const VARIANT_GAP = 24;
const LABEL_GAP = 12;
const SECTION_PADDING = 64;
const SECTION_MAX_WIDTH = 2400;

function isModeLimit(err: unknown) {
  return err instanceof Error && /limit|upgrade|plan/i.test(err.message);
}

async function syncPage(name: string, create: boolean): Promise<PageNode | undefined> {
  await figma.loadAllPagesAsync();
  const found = figma.root.children.find((p) => p.name === name);
  if (found || !create) return found;
  const page = figma.createPage();
  page.name = name;
  return page;
}

function existingVariants(page: PageNode): ExistingVariant[] {
  return page
    .findAllWithCriteria({ types: ["COMPONENT"] })
    .filter((c) => c.getPluginData(KEY.storyId))
    .map((c) => ({
      nodeId: c.id,
      storyId: c.getPluginData(KEY.storyId),
      variantKey: c.getPluginData(KEY.variant),
      hash: c.getPluginData(KEY.hash),
      name: c.name,
    }));
}

/**
 * One collection with a mode per theme. When the plan allows one mode (Starter), one collection per theme instead;
 * components are then bound to the first theme's collection.
 */
async function upsertTokens(payload: SyncPayload, fallbacks: string[]): Promise<Map<string, Variable>> {
  const byName = new Map<string, Variable>();
  if (!payload.themes.length || (!payload.tokens.length && !payload.radii.length)) return byName;
  const local = await figma.variables.getLocalVariableCollectionsAsync();

  const collectionFor = (name: string, modes: string[]) => {
    const collection = local.find((c) => c.name === name) ?? figma.variables.createVariableCollection(name);
    if (!local.includes(collection)) collection.renameMode(collection.defaultModeId, modes[0]);
    for (const mode of modes) {
      if (!collection.modes.some((m) => m.name === mode)) collection.addMode(mode);
    }
    return collection;
  };

  let targets: { collection: VariableCollection; themes: number[] }[];
  try {
    targets = [{ collection: collectionFor(COLLECTION, payload.themes), themes: payload.themes.map((_, i) => i) }];
  } catch (err) {
    if (!isModeLimit(err)) throw err;
    fallbacks.push(`one variable mode per collection on this plan: one "${COLLECTION}" collection per theme`);
    targets = payload.themes.map((theme, i) => ({
      collection: collectionFor(`${COLLECTION} / ${theme}`, [theme]),
      themes: [i],
    }));
  }

  for (const [t, { collection, themes }] of targets.entries()) {
    const variables = await Promise.all(collection.variableIds.map((id) => figma.variables.getVariableByIdAsync(id)));
    const existing = new Map(
      variables.filter((v): v is Variable => v !== null).map((v) => [v.getPluginData(KEY.token), v]),
    );
    const upsert = (name: string, type: "COLOR" | "FLOAT", valueAt: (theme: number) => VariableValue) => {
      let variable = existing.get(name);
      if (!variable) {
        variable = figma.variables.createVariable(name.replace(/-/g, "/"), collection, type);
        variable.setPluginData(KEY.token, name);
      }
      for (const i of themes) {
        const mode = collection.modes.find((m) => m.name === payload.themes[i]);
        if (mode) variable.setValueForMode(mode.modeId, valueAt(i));
      }
      if (t === 0) byName.set(name, variable);
    };
    for (const token of payload.tokens) upsert(token.name, "COLOR", (i) => parseHex(token.values[i]));
    for (const radius of payload.radii) upsert(radius.name, "FLOAT", (i) => radius.values[i]);
  }
  return byName;
}

/** Binds each solid paint whose per-theme colors equal a token's; returns how many stayed unbound. */
function bindColors(
  variant: SyncVariant,
  build: Build,
  match: (t: string[] | null) => string | undefined,
  variables: Map<string, Variable>,
) {
  if (!variant.colorTuples || !variables.size) return 0;
  let unbound = 0;
  build.solids.forEach((slot, i) => {
    const variable = variables.get(match(variant.colorTuples?.[i] ?? null) ?? "");
    const node = slot.node as SceneNode & MinimalFillsMixin & MinimalStrokesMixin;
    const paints = slot.field === "fills" ? node.fills : node.strokes;
    if (!variable || !Array.isArray(paints) || paints[slot.index]?.type !== "SOLID") {
      unbound++;
      return;
    }
    const next = [...paints];
    next[slot.index] = figma.variables.setBoundVariableForPaint(next[slot.index] as SolidPaint, "color", variable);
    if (slot.field === "fills") node.fills = next;
    else node.strokes = next;
  });
  return unbound;
}

const CORNERS = ["topLeftRadius", "topRightRadius", "bottomRightRadius", "bottomLeftRadius"] as const;

/** Binds each radius whose per-theme px equal a radius token's; returns how many stayed unbound. */
function bindRadii(
  variant: SyncVariant,
  build: Build,
  match: (t: number[] | null | undefined) => string | undefined,
  variables: Map<string, Variable>,
) {
  if (!variant.radiusTuples || !variables.size) return 0;
  let unbound = 0;
  build.radii.forEach((slot, i) => {
    const tuple = variant.radiusTuples?.[i];
    // square in every theme: html-to-figma writes explicit zeros, and there is nothing to bind
    if (tuple?.every((v) => v === 0)) return;
    const variable = variables.get(match(tuple) ?? "");
    if (!variable || !("topLeftRadius" in slot.node)) {
      unbound++;
      return;
    }
    const node = slot.node as SceneNode & RectangleCornerMixin;
    for (const field of slot.field === "cornerRadius" ? CORNERS : [slot.field]) node.setBoundVariable(field, variable);
  });
  return unbound;
}

interface Run {
  match: (t: string[] | null | undefined) => string | undefined;
  matchRadius: (t: number[] | null | undefined) => string | undefined;
  variables: Map<string, Variable>;
  unbound: number;
  unboundRadii: number;
  fallbacks: Set<string>;
  images: ImageStore;
}

/** Clears the component and builds the variant's layers or SVG into it, keeping the node (and its id). */
async function fill(component: ComponentNode, owner: SyncComponent, variant: SyncVariant, run: Run) {
  for (const child of [...component.children]) child.remove();
  component.resizeWithoutConstraints(variant.width, variant.height);
  component.fills = [];
  component.clipsContent = false;
  component.name = owner.variants.length > 1 ? variantName(variant.props) : owner.name;
  const build = newBuild(run.images);
  if (variant.svg) {
    const svg = figma.createNodeFromSvg(variant.svg);
    component.appendChild(svg);
    svg.x = 0;
    svg.y = 0;
  } else if (variant.layers?.length) {
    await buildInto(component, variant.layers as Layer[], build);
  }
  for (const f of build.fallbacks) run.fallbacks.add(`font ${f}`);
  run.unbound += bindColors(variant, build, run.match, run.variables);
  run.unboundRadii += bindRadii(variant, build, run.matchRadius, run.variables);
  component.setPluginData(KEY.storyId, variant.storyId);
  component.setPluginData(KEY.variant, variant.variantKey);
  component.setPluginData(KEY.hash, variant.hash);
}

function arrangeVariants(set: ComponentSetNode) {
  const children = [...set.children] as ComponentNode[];
  const positions = gridLayout(children, VARIANT_GAP, SECTION_MAX_WIDTH / 2);
  children.forEach((c, i) => {
    c.x = VARIANT_GAP + positions[i].x;
    c.y = VARIANT_GAP + positions[i].y;
  });
  const right = Math.max(...children.map((c) => c.x + c.width));
  const bottom = Math.max(...children.map((c) => c.y + c.height));
  set.resizeWithoutConstraints(right + VARIANT_GAP, bottom + VARIANT_GAP);
}

function sectionFor(page: PageNode, category: string): SectionNode {
  const sections = page.children.filter((n): n is SectionNode => n.type === "SECTION");
  const found = sections.find((s) => s.getPluginData(KEY.category) === category);
  if (found) return found;
  const section = figma.createSection();
  section.name = category;
  // a light neutral backdrop: components with transparent backgrounds and dark text stay readable
  section.fills = [{ type: "SOLID", color: { r: 0.96, g: 0.96, b: 0.97 } }];
  section.setPluginData(KEY.category, category);
  page.appendChild(section);
  const right = Math.max(0, ...sections.map((s) => s.x + s.width + GAP * 2));
  section.x = right;
  section.y = 0;
  return section;
}

/** Puts a newly created set or component below what the section already holds, with a label above it. */
async function placeNew(section: SectionNode, node: SceneNode, title: string) {
  const { font } = await loadFont("Inter", "Medium");
  const label = figma.createText();
  label.fontName = font;
  label.characters = title;
  label.fontSize = 16;
  label.setPluginData(KEY.label, title);
  section.appendChild(label);
  section.appendChild(node);

  const others = section.children.filter((c) => c !== node && c !== label);
  const rowY = others.length ? Math.max(...others.map((c) => c.y + c.height)) + GAP : SECTION_PADDING;
  const sameRow = others.filter((c) => c.y + c.height + GAP > rowY - GAP && c.type !== "TEXT");
  const x = sameRow.length ? Math.max(...sameRow.map((c) => c.x + c.width)) + GAP : SECTION_PADDING;
  const fits = x + node.width <= SECTION_MAX_WIDTH;
  label.x = fits ? x : SECTION_PADDING;
  label.y = fits && sameRow.length ? Math.min(...sameRow.map((c) => c.y)) : rowY;
  node.x = label.x;
  node.y = label.y + label.height + LABEL_GAP;

  const right = Math.max(...section.children.map((c) => c.x + c.width));
  const bottom = Math.max(...section.children.map((c) => c.y + c.height));
  section.resizeWithoutConstraints(right + SECTION_PADDING, bottom + SECTION_PADDING);
}

function ownerOf(page: PageNode, title: string): ComponentSetNode | ComponentNode | undefined {
  return page
    .findAllWithCriteria({ types: ["COMPONENT_SET", "COMPONENT"] })
    .find((n) => n.getPluginData(KEY.title) === title) as ComponentSetNode | ComponentNode | undefined;
}

export async function syncStorybook(input: SyncInput, ctx: OpContext) {
  const { payload } = input;
  const page = await syncPage(input.page, !input.dryRun);
  const plan = planSync(payload, page ? existingVariants(page) : [], input.force);
  const summary = {
    created: plan.create.length,
    updated: plan.update.length,
    unchanged: plan.unchanged.length,
    orphaned: plan.orphaned.map(({ nodeId, storyId, variantKey, name }) => ({ nodeId, storyId, variantKey, name })),
    unboundColors: 0,
    unboundRadii: 0,
    fallbacks: [] as string[],
    pageId: page?.id,
    dryRun: input.dryRun,
  };
  if (input.dryRun || !page) return summary;

  const tokenFallbacks: string[] = [];
  const run: Run = {
    match: tokenIndex(payload.tokens),
    matchRadius: tokenIndex(payload.radii),
    variables: await upsertTokens(payload, tokenFallbacks),
    unbound: 0,
    unboundRadii: 0,
    fallbacks: new Set(tokenFallbacks),
    images: imageStore(payload.images),
  };

  const toUpdate = new Map(plan.update.map((u) => [u.variant, u.nodeId]));
  const toCreate = new Set(plan.create.map((c) => c.variant));

  for (const [i, component] of payload.components.entries()) {
    const fresh: ComponentNode[] = [];
    for (const variant of component.variants) {
      const nodeId = toUpdate.get(variant);
      if (nodeId) {
        const node = await figma.getNodeByIdAsync(nodeId);
        if (node?.type === "COMPONENT") await fill(node, component, variant, run);
      } else if (toCreate.has(variant)) {
        const node = figma.createComponent();
        // created on the current page; combineAsVariants needs it on the sync page with its set
        page.appendChild(node);
        await fill(node, component, variant, run);
        fresh.push(node);
      }
    }

    if (fresh.length) {
      const section = sectionFor(page, component.category);
      const owner = ownerOf(page, component.title);
      if (owner?.type === "COMPONENT_SET") {
        for (const node of fresh) owner.appendChild(node);
        arrangeVariants(owner);
      } else if (!owner && fresh.length === 1 && component.variants.length === 1) {
        fresh[0].setPluginData(KEY.title, component.title);
        await placeNew(section, fresh[0], component.name);
      } else {
        // a single component grows into a set; combining keeps every component's node id
        const members = owner ? [owner, ...fresh] : fresh;
        const at = owner ? { parent: owner.parent!, x: owner.x, y: owner.y } : undefined;
        if (owner) owner.setPluginData(KEY.title, "");
        for (const node of members)
          if (node.name === component.name) node.name = variantName(planProps(component, node));
        const set = figma.combineAsVariants(members, at?.parent && "appendChild" in at.parent ? at.parent : section);
        set.name = component.name;
        set.setPluginData(KEY.title, component.title);
        arrangeVariants(set);
        if (at) {
          set.x = at.x;
          set.y = at.y;
        } else await placeNew(section, set, component.name);
      }
    }
    ctx.progress(i + 1, payload.components.length, component.title);
  }

  summary.unboundColors = run.unbound;
  summary.unboundRadii = run.unboundRadii;
  summary.fallbacks = [...run.fallbacks];
  return summary;
}

/** The props of the variant a component was built from, for renaming it when it joins a set. */
function planProps(component: SyncComponent, node: ComponentNode): Record<string, string> {
  const key = node.getPluginData(KEY.variant);
  const variant = component.variants.find((v) => v.variantKey === key);
  return variant?.props ?? { Story: node.name };
}
