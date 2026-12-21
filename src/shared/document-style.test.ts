import { describe, expect, it } from "vite-plus/test";
import {
  DOCUMENT_ACCENT_SWATCHES,
  documentBrandFrom,
  documentFontFrom,
  documentFontStack,
  documentStyleForUpdate,
  resolveDocumentStyle,
} from "./document-style";

describe("shared document style options", () => {
  it("offers the color documents have until one is saved", () => {
    expect(DOCUMENT_ACCENT_SWATCHES).toContain(documentBrandFrom({}).accentColor);
  });

  it("keeps legacy Brand and document font values mapped identically", () => {
    expect(documentFontFrom("Modern")).toBe("sans");
    expect(documentFontFrom("Classic")).toBe("serif");
    expect(documentFontFrom("Mono")).toBe("mono");
    expect(documentFontFrom("sans")).toBe("sans");
    expect(documentFontFrom("serif")).toBe("serif");
    expect(documentFontFrom("classic")).toBe("classic");
    expect(documentFontFrom("mono")).toBe("mono");
    expect(documentFontStack("serif")).toContain("Georgia");
    expect(documentFontStack("classic")).toContain("Trebuchet MS");
    expect(documentBrandFrom({ brand: { font: "Classic" } }).font).toBe("serif");
    expect(documentBrandFrom({ brand: { font: "classic" } }).font).toBe("classic");
  });
});

describe("documentStyleForUpdate", () => {
  it("does not freeze legacy ignored defaults when only templateStyle is chosen", () => {
    const legacyRaw = {
      accentColor: "#1e293b",
      fontFamily: "sans",
      templateStyle: "modern",
      lines: [],
    };
    const next = documentStyleForUpdate(legacyRaw, {
      templateStyle: "classic",
      styleOverride: true,
    });
    expect(next.accentColor).toBeUndefined();
    expect(next.fontFamily).toBeUndefined();
    expect(next.templateStyle).toBe("classic");
    expect(next.styleOverride).toBe(true);

    const brand = {
      accentColor: "#e11d48",
      font: "mono" as const,
      template: "modern" as const,
      showLogo: true,
      showTaxNumber: true,
    };
    expect(resolveDocumentStyle(next, brand)).toMatchObject({
      accentColor: "#e11d48",
      fontFamily: "mono",
      templateStyle: "classic",
    });
  });

  it("keeps real non-default legacy overrides when adding a template override", () => {
    const legacyRaw = {
      accentColor: "#0d9488",
      fontFamily: "serif",
      templateStyle: "modern",
    };
    const next = documentStyleForUpdate(legacyRaw, {
      templateStyle: "simple",
      styleOverride: true,
    });
    expect(next).toMatchObject({
      accentColor: "#0d9488",
      fontFamily: "serif",
      templateStyle: "simple",
      styleOverride: true,
    });
  });
});
