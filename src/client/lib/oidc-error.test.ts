import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { takeOidcError } from "./oidc-error";

/** A document whose cookie jar keeps what's set and records every write. */
function jar(initial: string) {
  const writes: string[] = [];
  vi.stubGlobal("document", {
    get cookie() {
      return initial;
    },
    set cookie(v: string) {
      writes.push(v);
    },
  });
  return writes;
}

afterEach(() => vi.unstubAllGlobals());

describe("the single sign-on error cookie", () => {
  it("is read once and cleared", () => {
    const writes = jar("bosbooks_oidc_error=That%20didn't%20work");
    expect(takeOidcError()).toBe("That didn't work");
    expect(writes).toContainEqual(expect.stringMatching(/^bosbooks_oidc_error=; .*Max-Age=0/));
  });

  it("is still read under its name before the rename to BosBooks, and cleared too", () => {
    const writes = jar("freshbos_oidc_error=Old%20error");
    expect(takeOidcError()).toBe("Old error");
    expect(writes).toContainEqual(expect.stringMatching(/^freshbos_oidc_error=; .*Max-Age=0/));
    // The new name wins when both are there.
    jar("bosbooks_oidc_error=New; freshbos_oidc_error=Old");
    expect(takeOidcError()).toBe("New");
    jar("freshbos_oidc_error=Old; bosbooks_oidc_error=New");
    expect(takeOidcError()).toBe("New");
  });
});
