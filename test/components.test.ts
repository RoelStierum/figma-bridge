import { describe, expect, it } from "vitest";
import { parseVariantName, resolveProperties, resolvePropertyKey, variantName } from "../src/shared/components.js";
import { ops, resolveRefs } from "../src/shared/ops.js";

describe("variant names", () => {
  it("builds Figma's Prop=Value list in the given order and parses it back", () => {
    const props = { State: "Open", Size: "Large", Disabled: "false" };
    const name = variantName(props);
    expect(name).toBe("State=Open, Size=Large, Disabled=false");
    expect(parseVariantName(name)).toEqual(props);
  });

  it("trims and stringifies booleans", () => {
    expect(variantName({ " Loading ": true, Size: " S " })).toBe("Loading=true, Size=S");
  });

  it("rejects the separators and empty parts", () => {
    expect(() => variantName({ "A=B": "x" })).toThrow(/not allowed/);
    expect(() => variantName({ A: "x, y" })).toThrow(/not allowed/);
    expect(() => variantName({ A: "" })).toThrow(/needs a name and a value/);
    expect(() => variantName({})).toThrow(/at least one/);
  });

  it("ignores parts without = when parsing", () => {
    expect(parseVariantName("Primary, Size=L")).toEqual({ Size: "L" });
  });
});

describe("component property keys", () => {
  const definitions = { "Label#12:0": {}, "Show icon#12:1": {}, State: {}, "Icon#3:1": {}, "Icon#3:2": {} };

  it("accepts plain names, full keys and variant names", () => {
    expect(resolvePropertyKey(definitions, "Label")).toBe("Label#12:0");
    expect(resolvePropertyKey(definitions, "Show icon#12:1")).toBe("Show icon#12:1");
    expect(resolvePropertyKey(definitions, "State")).toBe("State");
  });

  it("explains unknown and ambiguous names", () => {
    expect(() => resolvePropertyKey(definitions, "Color")).toThrow(/available: Label, Show icon, State, Icon, Icon/);
    expect(() => resolvePropertyKey(definitions, "Icon")).toThrow(/several properties/);
  });

  it("maps a whole props object", () => {
    expect(resolveProperties(definitions, { Label: "Start", State: "Open" })).toEqual({
      "Label#12:0": "Start",
      State: "Open",
    });
  });
});

describe("M3 schemas", () => {
  it("create_component needs fromNode or a size", () => {
    expect(ops.create_component.input.safeParse({ fromNode: "1:2" }).success).toBe(true);
    expect(ops.create_component.input.safeParse({ width: 100, height: 40 }).success).toBe(true);
    expect(ops.create_component.input.safeParse({ width: 100 }).success).toBe(false);
  });

  it("combine_as_variants needs one props object per id", () => {
    const base = { ids: ["1:1", "1:2"] };
    expect(ops.combine_as_variants.input.safeParse(base).success).toBe(true);
    expect(ops.combine_as_variants.input.safeParse({ ...base, variantProps: [{ State: "Open" }] }).success).toBe(false);
  });

  it("create_variable_collection defaults to one mode", () => {
    expect(ops.create_variable_collection.input.parse({ name: "theme" }).modes).toEqual(["Default"]);
  });

  it("bind_variable only accepts bindable fields", () => {
    expect(ops.bind_variable.input.parse({ id: "1:1", variableId: "V:1", field: "fills" }).index).toBe(0);
    expect(ops.bind_variable.input.safeParse({ id: "1:1", variableId: "V:1", field: "rotation" }).success).toBe(false);
  });
});

describe("batch refs for M3 fields", () => {
  const refs = new Map([
    ["card", "1:1"],
    ["open", "1:2"],
    ["theme", "VariableCollectionId:1:3"],
    ["surface", "VariableID:1:4"],
  ]);

  it("resolves component, collection, variable and list fields", () => {
    expect(
      resolveRefs(
        { ids: ["@card", "@open", "9:9"], componentId: "@card", collectionId: "@theme", variableId: "@surface" },
        refs,
      ),
    ).toEqual({
      ids: ["1:1", "1:2", "9:9"],
      componentId: "1:1",
      collectionId: "VariableCollectionId:1:3",
      variableId: "VariableID:1:4",
    });
  });

  it("resolves known refs in property values and keeps text that only looks like one", () => {
    expect(
      resolveRefs({ defaultValue: "@card", properties: { Icon: "@open", Label: "@handle", On: true } }, refs),
    ).toEqual({ defaultValue: "1:1", properties: { Icon: "1:2", Label: "@handle", On: true } });
  });

  it("leaves values outside id fields alone", () => {
    expect(resolveRefs({ name: "@card", values: { Light: "@x" } }, refs)).toEqual({
      name: "@card",
      values: { Light: "@x" },
    });
  });
});
