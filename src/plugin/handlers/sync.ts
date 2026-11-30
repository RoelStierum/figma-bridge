import { parseHex } from "../../shared/color.js";
import { variantName } from "../../shared/components.js";
import type { Layer } from "../../shared/ops.js";
import {
  buildOrder,
  gridLayout,
  instanceEdge,
  planSync,
  tokenIndex,
  type ExistingVariant,
  type SyncComponent,
  type SyncInput,
  type SyncPayload,
  type SyncVariant,
} from "../../shared/sync.js";
import type { OpContext } from "../messages.js";
import {
  buildAsRoot,
  buildInto,
  imageStore,
  isLayoutRoot,
  newBuild,
  skipOwnSlots,
  type Build,
  type ImageStore,
} from "./layer-tree.js";
import { loadFont } from "./nodes.js";
import { bindPaintColor } from "./variables.js";

const KEY = {
  title: "sb:title",
  storyId: "sb:storyId",
  variant: "sb:variantKey",
  hash: "sb:hash",
  category: "sb:category",
  label: "sb:label",
  token: "sb:token",
  screen: "sb:screen",
};
const SCREENS_PAGE = "Screens";
const SCREEN_MIN = { width: 1000, height: 600 };
const SCREEN_GAP = 200;
const SCREENS_PER_ROW = 4;
const COLLECTION = "Storybook tokens";
const GAP = 48;
const VARIANT_GAP = 24;
const LABEL_GAP = 12;
const SECTION_PADDING = 64;
const SECTION_MAX_WIDTH = 2400;

/**
 * The plugin runs on Figma's main thread: a sync of hundreds of components froze the whole app for minutes.
 * Yielding between components lets Figma draw and take input in between.
 */
// Yielding after every component made a no-change sync of 751 components take over 10 minutes: a timer in the
// plugin sandbox can wait far longer than its 0 ms. So it yields only after ~100 ms of work.
let lastYield = Date.now();
const breathe = async () => {
  if (Date.now() - lastYield < 100) return;
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  lastYield = Date.now();
};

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
    if (!slot) return;
    const variable = variables.get(match(variant.colorTuples?.[i] ?? null) ?? "");
    const node = slot.node as SceneNode & MinimalFillsMixin & MinimalStrokesMixin;
    if (!variable || !bindPaintColor(node, slot.field, slot.index, variable)) unbound++;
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
    if (!slot) return;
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
  /** Synced components by Storybook title, kept current as the sync creates them. */
  owners: Map<string, ComponentSetNode | ComponentNode>;
  blocked: Set<string>;
  instances: number;
}

/** Clears the component and builds the variant's layers or SVG into it, keeping the node (and its id). */
async function fill(component: ComponentNode, owner: SyncComponent, variant: SyncVariant, run: Run) {
  for (const child of [...component.children]) child.remove();
  // a previous sync may have made it auto layout; a re-sync starts from a plain frame
  component.layoutMode = "NONE";
  component.resizeWithoutConstraints(variant.width, variant.height);
  component.fills = [];
  component.strokes = [];
  component.effects = [];
  component.cornerRadius = 0;
  component.opacity = 1;
  component.clipsContent = false;
  component.name = owner.variants.length > 1 ? variantName(variant.props) : owner.name;
  const build = newBuild(run.images);
  build.componentFor = (title) => {
    if (run.blocked.has(instanceEdge(owner.title, title))) return undefined;
    const found = run.owners.get(title);
    // the node may be the one being filled, or deleted since the sync started
    return found && !found.removed && found !== component && found !== component.parent ? found : undefined;
  };
  let layers = (variant.layers ?? []) as Layer[];
  // the story's padded wrapper around the component, cropped away: its one child is the component itself
  for (;;) {
    const [outer] = layers;
    const inner = outer?.children?.length === 1 ? outer.children[0] : undefined;
    if (layers.length !== 1 || outer.type !== "FRAME" || inner?.type !== "FRAME" || isLayoutRoot(layers, variant)) break;
    const x = (Number(outer.x) || 0) + (Number(inner.x) || 0);
    const y = (Number(outer.y) || 0) + (Number(inner.y) || 0);
    const near = (a: unknown, b: number) => Math.abs((Number(a) || 0) - b) <= 1;
    if (!near(x, 0) || !near(y, 0) || !near(inner.width, variant.width) || !near(inner.height, variant.height)) break;
    skipOwnSlots(outer, build);
    layers = [{ ...inner, x: 0, y: 0, layoutChild: undefined }];
  }
  if (variant.svg) {
    const svg = figma.createNodeFromSvg(variant.svg);
    component.appendChild(svg);
    svg.x = 0;
    svg.y = 0;
  } else if (isLayoutRoot(layers, variant)) {
    await buildAsRoot(component, layers[0], build);
  } else if (layers.length) {
    await buildInto(component, layers, build);
  }
  // nested components show their properties on the component holding them, without digging into its layers
  if (build.instances) {
    for (const inst of component.findAllWithCriteria({ types: ["INSTANCE"] })) {
      let outer = inst.parent;
      while (outer && outer !== component && outer.type !== "INSTANCE") outer = outer.parent;
      if (outer !== component) continue;
      try {
        inst.isExposedInstance = true;
      } catch {
        // a component without properties cannot be exposed
      }
    }
  }
  for (const f of build.fallbacks) run.fallbacks.add(`font ${f}`);
  run.unbound += bindColors(variant, build, run.match, run.variables);
  run.unboundRadii += bindRadii(variant, build, run.matchRadius, run.variables);
  run.instances += build.instances;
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
  return section;
}

/** A set's or component's title label; created when missing. */
async function labelFor(section: SectionNode, owner: SceneNode): Promise<TextNode> {
  const existing = section.children.find(
    (c): c is TextNode => c.type === "TEXT" && c.getPluginData(KEY.label) === owner.id,
  );
  if (existing) {
    if (existing.characters !== owner.name) existing.characters = owner.name;
    return existing;
  }
  const { font } = await loadFont("Inter", "Medium");
  const label = figma.createText();
  label.fontName = font;
  label.characters = owner.name;
  label.fontSize = 16;
  label.setPluginData(KEY.label, owner.id);
  section.appendChild(label);
  return label;
}

/**
 * Lays the whole page out again after every sync: variants in a grid inside each set, each set under its label in a
 * grid inside its section, sections side by side. Rebuilt components change size, so positions from an earlier sync
 * cannot be kept without overlap.
 */
async function relayout(page: PageNode, order: Map<string, number>) {
  const rank = (title: string) => order.get(title) ?? Number.MAX_SAFE_INTEGER;
  const sections = page.children
    .filter((n): n is SectionNode => n.type === "SECTION" && n.getPluginData(KEY.category) !== "")
    .sort((a, b) => a.x - b.x);

  let sectionX = 0;
  for (const section of sections) {
    const owners = section.children
      .filter((c): c is ComponentSetNode | ComponentNode => c.type === "COMPONENT_SET" || c.type === "COMPONENT")
      .sort((a, b) => rank(a.getPluginData(KEY.title)) - rank(b.getPluginData(KEY.title)) || a.x - b.x);
    // labels left from an older layout or from deleted components
    const ownerIds = new Set(owners.map((o) => o.id));
    for (const c of [...section.children]) {
      if (c.type === "TEXT" && c.getPluginData(KEY.label) && !ownerIds.has(c.getPluginData(KEY.label))) c.remove();
    }

    const blocks: { owner: SceneNode; label: TextNode; width: number; height: number }[] = [];
    for (const owner of owners) {
      await breathe();
      if (owner.type === "COMPONENT_SET") arrangeVariants(owner);
      const label = await labelFor(section, owner);
      blocks.push({
        owner,
        label,
        width: Math.max(owner.width, label.width),
        height: label.height + LABEL_GAP + owner.height,
      });
    }
    const positions = gridLayout(blocks, GAP * 2, SECTION_MAX_WIDTH);
    blocks.forEach(({ owner, label }, i) => {
      label.x = SECTION_PADDING + positions[i].x;
      label.y = SECTION_PADDING + positions[i].y;
      owner.x = label.x;
      owner.y = label.y + label.height + LABEL_GAP;
    });
    const right = Math.max(SECTION_PADDING, ...section.children.map((c) => c.x + c.width));
    const bottom = Math.max(SECTION_PADDING, ...section.children.map((c) => c.y + c.height));
    section.resizeWithoutConstraints(right + SECTION_PADDING, bottom + SECTION_PADDING);
    section.x = sectionX;
    section.y = 0;
    sectionX += section.width + GAP * 2;
  }
}

/**
 * Present only shows top-level frames, and the components page holds sections. Every full-page variant (a page
 * template, an app shell) gets a frame with an instance of it on a Screens page, so the file can be presented and
 * the screens follow each sync. Frames are matched by story and variant; frames the user added are left alone.
 */
async function upsertScreens(page: PageNode, order: Map<string, number>): Promise<number> {
  const rank = (c: ComponentNode) => order.get(ownerTitle(c)) ?? Number.MAX_SAFE_INTEGER;
  const full = (page.findAllWithCriteria({ types: ["COMPONENT"] }) as ComponentNode[])
    .filter((c) => c.getPluginData(KEY.storyId) && c.width >= SCREEN_MIN.width && c.height >= SCREEN_MIN.height)
    .sort((a, b) => rank(a) - rank(b));
  if (!full.length) return 0;

  // The Starter plan allows three pages: then the screens go on the components page, below the sections.
  let screens: PageNode;
  let top = 0;
  try {
    screens = (await syncPage(SCREENS_PAGE, true))!;
  } catch (err) {
    if (!/pages|upgrade|plan/i.test(err instanceof Error ? err.message : String(err))) throw err;
    screens = page;
    const sections = page.children.filter((n) => n.type === "SECTION");
    top = Math.max(0, ...sections.map((s) => s.y + s.height)) + SCREEN_GAP * 2;
  }
  const frames = new Map(
    screens.children
      .filter((n): n is FrameNode => n.type === "FRAME" && n.getPluginData(KEY.screen) !== "")
      .map((f) => [f.getPluginData(KEY.screen), f]),
  );
  const placed: FrameNode[] = [];
  for (const component of full) {
    const key = `${component.getPluginData(KEY.storyId)}|${component.getPluginData(KEY.variant)}`;
    let frame = frames.get(key);
    if (!frame) {
      frame = figma.createFrame();
      frame.setPluginData(KEY.screen, key);
      frame.clipsContent = true;
      frame.appendChild(component.createInstance());
      screens.appendChild(frame);
    }
    const set = component.parent?.type === "COMPONENT_SET" ? component.parent : undefined;
    frame.name = set ? `${set.name} – ${component.name}` : component.name;
    frame.resize(component.width, component.height);
    placed.push(frame);
    await breathe();
  }
  const rowWidth = SCREENS_PER_ROW * (Math.max(...placed.map((f) => f.width)) + SCREEN_GAP);
  gridLayout(placed, SCREEN_GAP, rowWidth).forEach(({ x, y }, i) => {
    placed[i].x = x;
    placed[i].y = top + y;
  });
  return placed.length;
}

/** The Storybook title a variant belongs to: its own, or its component set's. */
function ownerTitle(component: ComponentNode): string {
  return component.getPluginData(KEY.title) || (component.parent as BaseNode | null)?.getPluginData?.(KEY.title) || "";
}

export async function syncStorybook(input: SyncInput, ctx: OpContext) {
  const started = Date.now();
  const { payload } = input;
  const page = await syncPage(input.page, !input.dryRun);
  const phases: Record<string, number> = {};
  let mark = Date.now();
  const phase = (name: string) => {
    phases[name] = Math.round((Date.now() - mark) / 100) / 10;
    mark = Date.now();
  };
  const plan = planSync(payload, page ? existingVariants(page) : [], input.force);
  phase("plan");
  const summary = {
    created: plan.create.length,
    updated: plan.update.length,
    unchanged: plan.unchanged.length,
    orphaned: plan.orphaned.map(({ nodeId, storyId, variantKey, name }) => ({ nodeId, storyId, variantKey, name })),
    unboundColors: 0,
    unboundRadii: 0,
    /** Nested components built as instances of their synced component. */
    instances: 0,
    fallbacks: [] as string[],
    pageId: page?.id,
    dryRun: input.dryRun,
    screens: 0,
    seconds: 0,
    phases: {} as Record<string, number>,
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
    owners: new Map(),
    blocked: new Set(),
    instances: 0,
  };
  for (const node of page.findAllWithCriteria({ types: ["COMPONENT_SET", "COMPONENT"] })) {
    const title = node.getPluginData(KEY.title);
    if (title && !run.owners.has(title)) run.owners.set(title, node);
  }

  phase("tokens");
  const toUpdate = new Map(plan.update.map((u) => [u.variant, u.nodeId]));
  const toCreate = new Set(plan.create.map((c) => c.variant));
  // nested components first, so the components holding them can use their instances
  const { order: buildSequence, blocked } = buildOrder(payload.components);
  run.blocked = blocked;

  for (const [done, i] of buildSequence.entries()) {
    const component = payload.components[i];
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
      const found = run.owners.get(component.title);
      const owner = found && !found.removed ? found : undefined;
      if (owner?.type === "COMPONENT_SET") {
        for (const node of fresh) owner.appendChild(node);
        arrangeVariants(owner);
      } else if (!owner && fresh.length === 1 && component.variants.length === 1) {
        fresh[0].setPluginData(KEY.title, component.title);
        fresh[0].name = component.name;
        section.appendChild(fresh[0]);
        run.owners.set(component.title, fresh[0]);
      } else {
        // a single component grows into a set; combining keeps every component's node id
        const members = owner ? [owner, ...fresh] : fresh;
        if (owner) owner.setPluginData(KEY.title, "");
        for (const node of members)
          if (node.name === component.name) node.name = variantName(planProps(component, node));
        const set = figma.combineAsVariants(members, section);
        set.name = component.name;
        set.setPluginData(KEY.title, component.title);
        run.owners.set(component.title, set);
      }
    }
    ctx.progress(done + 1, payload.components.length, component.title);
    await breathe();
  }

  const order = new Map(payload.components.map((c, i) => [c.title, i]));
  phase("build");
  await relayout(page, order);
  phase("layout");
  summary.screens = await upsertScreens(page, order);
  phase("screens");
  summary.phases = phases;

  summary.unboundColors = run.unbound;
  summary.unboundRadii = run.unboundRadii;
  summary.instances = run.instances;
  summary.fallbacks = [...run.fallbacks];
  summary.seconds = Math.round((Date.now() - started) / 1000);
  return summary;
}

/** The props of the variant a component was built from, for renaming it when it joins a set. */
function planProps(component: SyncComponent, node: ComponentNode): Record<string, string> {
  const key = node.getPluginData(KEY.variant);
  const variant = component.variants.find((v) => v.variantKey === key);
  return variant?.props ?? { Story: node.name };
}
