import { describe, expect, it } from "vite-plus/test";
import {
  base64UrlToString,
  booleanFlag,
  booleanToInteger,
  bytesToBase64Url,
  decodeJwtPayload,
  sourceId,
} from "./context";

describe("Workers-compatible encoding helpers", () => {
  it("encodes base64url exactly like Node's Buffer", () => {
    for (const text of [
      "",
      "a",
      "ab",
      "abc",
      "héllo wörld ✓",
      JSON.stringify({ name: "Acme GmbH", n: 1 }),
    ]) {
      const bytes = new TextEncoder().encode(text);
      expect(bytesToBase64Url(bytes)).toBe(Buffer.from(text).toString("base64url"));
      expect(base64UrlToString(Buffer.from(text).toString("base64url"))).toBe(text);
    }
  });

  it("keeps the fallback source id of records without an id stable", () => {
    const raw = {
      label: "Globex Corp",
      note: "no id field here, so the id is derived from the JSON",
    };
    expect(sourceId(raw)).toBe(Buffer.from(JSON.stringify(raw)).toString("base64url").slice(0, 48));
  });

  it("decodes JWT payloads", () => {
    const jwt = `h.${Buffer.from(JSON.stringify({ original_filename: "receipt.pdf" })).toString("base64url")}.s`;
    expect(decodeJwtPayload(jwt)).toEqual({ original_filename: "receipt.pdf" });
    expect(decodeJwtPayload("not-a-jwt")).toBeNull();
  });

  it("reads boolean, numeric and string flags without treating 'false' or '0' as true", () => {
    for (const v of [true, 1, "true", "TRUE", " 1 "]) {
      expect(booleanFlag(v), String(v)).toBe(true);
      expect(booleanToInteger(v), String(v)).toBe(1);
    }
    for (const v of [false, 0, "false", "FALSE", "0", " 0 "]) {
      expect(booleanFlag(v), String(v)).toBe(false);
      expect(booleanToInteger(v), String(v)).toBe(0);
    }
    for (const v of [null, undefined, "", "maybe", Number.NaN]) {
      expect(booleanFlag(v), String(v)).toBeNull();
      expect(booleanToInteger(v), String(v)).toBeNull();
    }
  });
});
