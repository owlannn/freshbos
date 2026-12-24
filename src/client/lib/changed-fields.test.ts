import { describe, expect, it } from "vite-plus/test";
import { changesToSave } from "./changed-fields";

describe("changesToSave", () => {
  const opened = { name: "Shelf", trackInventory: true, inventory: "10" };

  it("sends only what was edited, whatever else changed since", () => {
    expect(
      changesToSave(
        "items",
        opened,
        { ...opened, name: "Oak shelf" },
        { ...opened, inventory: "7" },
      ),
    ).toEqual({ name: "Oak shelf" });
  });

  it("refuses when the edited field was changed elsewhere too, or is gone", () => {
    const edited = { ...opened, inventory: "25" };
    const refused = /This item was changed somewhere else/;
    expect(() => changesToSave("items", opened, edited, { ...opened, inventory: "7" })).toThrow(
      refused,
    );
    // Tracking was turned off: saving a count would turn it on again.
    expect(() =>
      changesToSave<Record<string, unknown>>("items", opened, edited, {
        name: "Shelf",
        trackInventory: false,
      }),
    ).toThrow(refused);
  });

  it("lets a save through that already arrived once", () => {
    const edited = { ...opened, inventory: "25" };
    expect(changesToSave("items", opened, edited, edited)).toEqual({ inventory: "25" });
  });
});
