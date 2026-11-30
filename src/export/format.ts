import { z } from "zod";

export const EXPORT_VERSION = 1;

/** Corner radius fields a layer can carry, in the order radiusTuples (and the importer) walk them. */
export const RADIUS_FIELDS = [
  "cornerRadius",
  "topLeftRadius",
  "topRightRadius",
  "bottomRightRadius",
  "bottomLeftRadius",
] as const;
export type RadiusField = (typeof RADIUS_FIELDS)[number];

const Scalar = z.union([z.string(), z.number(), z.boolean()]);

/**
 * A layer for a component of another story inside this one. `component` is that story's title; `props` are the
 * scalar props it was rendered with and `texts` its texts in depth-first order. Its only child is the subtree as
 * drawn, for when the component is not in the file (or would nest itself).
 */
export const InstanceLayer = z.object({
  type: z.literal("INSTANCE"),
  component: z.string(),
  props: z.record(z.string(), z.string()),
  texts: z.array(z.string()),
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
  children: z.array(z.unknown()),
});
export type InstanceLayer = z.infer<typeof InstanceLayer>;

export const Variant = z.object({
  storyId: z.string(),
  storyName: z.string(),
  /** Figma variant properties, e.g. { size: "small", loading: "false" } or { Story: "Default" }. */
  props: z.record(z.string(), z.string()),
  /** The args this variant was rendered with (only the ones the matrix varies). */
  args: z.record(z.string(), Scalar),
  kind: z.enum(["layers", "svg"]),
  layers: z.array(z.unknown()).optional(),
  svg: z.string().optional(),
  /**
   * Per solid paint, in depth-first fills-then-strokes order: its hex color in every theme (tokens.themes order),
   * or null where a theme changed the layer structure. Only present with more than one theme.
   */
  colorTuples: z.array(z.array(z.string()).nullable()).optional(),
  /** Like colorTuples for every RADIUS_FIELDS value a layer sets: its px value in every theme, or null. */
  radiusTuples: z.array(z.array(z.number()).nullable()).optional(),
  width: z.number(),
  height: z.number(),
  hash: z.string(),
});
export type Variant = z.infer<typeof Variant>;

export const Component = z.object({
  title: z.string(),
  category: z.string(),
  name: z.string(),
  /** "args" when the variants come from the first story's argTypes matrix, "stories" for one per story. */
  source: z.enum(["args", "stories"]),
  /** argTypes left at their default because varying them would exceed the cap. */
  pinned: z.array(z.string()),
  variants: z.array(Variant),
});
export type Component = z.infer<typeof Component>;

export const ReportEntry = z.object({ id: z.string(), reason: z.string() });

/** Larger images are left out (and reported): the sync sends the whole payload to the plugin. */
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

/**
 * One image the layers use. Paints reference it as `{ type: "IMAGE", imageRef, scaleMode }`.
 * SVG keeps its markup (imported as vectors); PNG, JPEG and GIF are base64.
 */
export const ImageAsset = z.object({ mime: z.string(), data: z.string() });
export type ImageAsset = z.infer<typeof ImageAsset>;

export const ExportFile = z.object({
  version: z.literal(EXPORT_VERSION),
  storybookUrl: z.string(),
  exportedAt: z.string(),
  tokens: z.object({
    themeGlobal: z.string().optional(),
    themes: z.array(z.string()),
    /** CSS custom property -> value per theme (colors as hex, lengths as px, everything else as computed). */
    values: z.record(z.string(), z.record(z.string(), z.string())),
  }),
  components: z.array(Component),
  /** Every image once, by content hash. */
  images: z.record(z.string(), ImageAsset).default({}),
  report: z.object({
    skipped: z.array(ReportEntry),
    fallbacks: z.array(ReportEntry),
    errors: z.array(ReportEntry),
  }),
});
export type ExportFile = z.infer<typeof ExportFile>;
