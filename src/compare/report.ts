export interface Row {
  title: string;
  storyId: string;
  props: Record<string, string>;
  /** Mean RGB difference 0-100; undefined when the comparison could not run. */
  score?: number;
  error?: string;
  /** Export size vs what the browser measured and what Figma exported. */
  size: { export: string; browser?: string; figma?: string };
  sizeMismatch: boolean;
  images?: { browser?: string; figma?: string; diff?: string };
}

export interface Options {
  include: string[];
  limit?: number;
  exportFile: string;
  out: string;
  bridge?: string;
  concurrency: number;
}

export function parseArgs(argv: string[], env: Record<string, string | undefined>): Options & { storybook: string } {
  const value = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  };
  const storybook = value("storybook") ?? env.STORYBOOK_URL;
  if (!storybook) throw new Error("set STORYBOOK_URL or pass --storybook <url>");
  const limit = value("limit");
  return {
    storybook,
    exportFile: value("export") ?? "exports/figma-export.json",
    out: value("out") ?? "compare",
    bridge: value("bridge"),
    include: (value("include") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    limit: limit ? Number(limit) : undefined,
    concurrency: Number(value("concurrency") ?? env.STORYBOOK_CONCURRENCY ?? 4),
  };
}

/** Two sizes "WxH" differ by more than a couple of pixels (rounding and anti-aliasing aside). */
export function sizesDiffer(a: string, b: string | undefined, tolerance = 3): boolean {
  if (!b) return false;
  const [aw, ah] = a.split("x").map(Number);
  const [bw, bh] = b.split("x").map(Number);
  return Math.abs(aw - bw) > tolerance || Math.abs(ah - bh) > tolerance;
}

export const BUCKETS = [
  { label: "close (< 5)", max: 5 },
  { label: "small differences (5-15)", max: 15 },
  { label: "clearly off (15-30)", max: 30 },
  { label: "very different (> 30)", max: Infinity },
] as const;

const escape = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

const propsText = (props: Record<string, string>) =>
  Object.entries(props)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");

/** Worst first; rows that failed to compare come first of all, they need a look too. */
export function sortRows(rows: Row[]): Row[] {
  return [...rows].sort((a, b) => (b.score ?? Infinity) - (a.score ?? Infinity));
}

export function renderReport(rows: Row[], meta: { storybook: string; exportFile: string; seconds: number }): string {
  const sorted = sortRows(rows);
  const scored = sorted.filter((r) => r.score !== undefined);
  const counts = BUCKETS.map((bucket, i) => ({
    label: bucket.label,
    count: scored.filter((r) => r.score! < bucket.max && (i === 0 || r.score! >= BUCKETS[i - 1].max)).length,
  }));
  const failed = sorted.length - scored.length;
  const mismatched = sorted.filter((r) => r.sizeMismatch).length;
  const row = (r: Row, i: number) => `
    <tr id="r${i}">
      <td class="meta">
        <div class="score ${r.score === undefined ? "err" : r.score >= 15 ? "bad" : r.score >= 5 ? "meh" : "ok"}">
          ${r.score === undefined ? "—" : r.score.toFixed(1)}</div>
        <div class="title">${escape(r.title)}</div>
        <div class="props">${escape(propsText(r.props))}</div>
        <div class="id">${escape(r.storyId)}</div>
        <div class="size${r.sizeMismatch ? " warn" : ""}">export ${r.size.export} · browser ${r.size.browser ?? "?"} · figma ${r.size.figma ?? "?"}</div>
        ${r.error ? `<div class="error">${escape(r.error)}</div>` : ""}
      </td>
      ${(["browser", "figma", "diff"] as const)
        .map((k) => {
          const src = r.images?.[k];
          return src ? `<td><img loading="lazy" src="${escape(src)}" alt="${k}"></td>` : "<td></td>";
        })
        .join("")}
    </tr>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Storybook vs Figma</title>
<style>
  :root { color-scheme: light dark; --bg: #f4f4f5; --card: #fff; --text: #18181b; --muted: #71717a; --line: #d4d4d8; }
  @media (prefers-color-scheme: dark) { :root { --bg: #18181b; --card: #27272a; --text: #f4f4f5; --muted: #a1a1aa; --line: #3f3f46; } }
  body { margin: 0; padding: 24px; background: var(--bg); color: var(--text); font: 13px/1.4 system-ui, sans-serif; }
  h1 { font-size: 18px; margin: 0 0 4px; } .muted { color: var(--muted); }
  .summary { display: flex; gap: 12px; flex-wrap: wrap; margin: 16px 0; }
  .summary div { background: var(--card); border: 1px solid var(--line); padding: 8px 12px; }
  .summary b { display: block; font-size: 18px; }
  ol { columns: 2; background: var(--card); border: 1px solid var(--line); padding: 12px 12px 12px 32px; }
  table { border-collapse: collapse; width: 100%; background: var(--card); }
  th { text-align: left; position: sticky; top: 0; background: var(--card); border-bottom: 1px solid var(--line); padding: 6px; }
  td { vertical-align: top; border-bottom: 1px solid var(--line); padding: 8px; }
  td img { max-width: 420px; max-height: 320px; border: 1px solid var(--line); background: repeating-conic-gradient(#ccc 0 25%, #fff 0 50%) 0 0 / 12px 12px; }
  .meta { width: 260px; } .score { font: 700 20px ui-monospace, monospace; }
  .ok { color: #16a34a; } .meh { color: #d97706; } .bad { color: #dc2626; } .err { color: var(--muted); }
  .title { font-weight: 600; } .props, .id, .size { color: var(--muted); font-family: ui-monospace, monospace; font-size: 11px; word-break: break-all; }
  .warn { color: #d97706; } .error { color: #dc2626; font-size: 12px; margin-top: 4px; }
</style></head><body>
<h1>Storybook vs Figma</h1>
<div class="muted">${escape(meta.storybook)} · ${escape(meta.exportFile)} · ${rows.length} variants in ${meta.seconds}s · score = mean RGB difference, 0 is identical</div>
<div class="summary">
  ${counts.map((c) => `<div><b>${c.count}</b>${escape(c.label)}</div>`).join("")}
  <div><b>${mismatched}</b>size differs</div>
  <div><b>${failed}</b>not compared</div>
</div>
<h2>Worst 20</h2>
<ol>${sorted
    .slice(0, 20)
    .map(
      (r, i) =>
        `<li><a href="#r${i}">${escape(r.title.split("/").pop() ?? r.title)}</a> ${escape(propsText(r.props))} — ${r.score === undefined ? escape(r.error ?? "failed") : r.score.toFixed(1)}</li>`,
    )
    .join("")}</ol>
<table><thead><tr><th>Variant</th><th>Storybook</th><th>Figma</th><th>Difference</th></tr></thead><tbody>
${sorted.map(row).join("")}
</tbody></table></body></html>`;
}
