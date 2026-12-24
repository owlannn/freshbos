// BosBooks was called Freshbos until v0.8.26, and its browser storage keys started with
// "freshbos:". They now start with "bosbooks:"; this moves the old ones over once, on page load,
// so drafts, dismissed banners, favourites and a running timer survive the update.

const OLD_PREFIX = "freshbos:";
const NEW_PREFIX = "bosbooks:";

type KeyStore = Pick<Storage, "length" | "key" | "getItem" | "setItem" | "removeItem">;

/** Renames every `freshbos:` key in `store` to `bosbooks:`, unless the new key already holds a value. */
export function migrateLegacyKeys(store: KeyStore | null | undefined): void {
  if (!store) return;
  try {
    const old: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (key?.startsWith(OLD_PREFIX)) old.push(key);
    }
    for (const key of old) {
      const value = store.getItem(key);
      const next = NEW_PREFIX + key.slice(OLD_PREFIX.length);
      if (value !== null && store.getItem(next) === null) store.setItem(next, value);
      store.removeItem(key);
    }
  } catch {
    // Storage disabled or full: the old values are just not carried over.
  }
}

/** Moves this browser's `freshbos:` localStorage and sessionStorage keys to `bosbooks:`. */
export function migrateLegacyStorage(): void {
  if (typeof window === "undefined") return;
  for (const name of ["localStorage", "sessionStorage"] as const) {
    let store: Storage | undefined;
    try {
      store = window[name];
    } catch {
      continue;
    }
    migrateLegacyKeys(store);
  }
}
