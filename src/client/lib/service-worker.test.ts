// public/sw.js, run with a stand-in for the service worker's `self`: what a clicked notification opens.
import { readFileSync } from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vite-plus/test";

type Win = { url: string; focus: () => Promise<Win>; navigate: (url: string) => Promise<Win> };

async function click(url: string, open: string[]) {
  const listeners: Record<string, (e: unknown) => void> = {};
  const navigated: string[] = [];
  const focused: string[] = [];
  const opened: string[] = [];
  const windows: Win[] = open.map((u) => {
    const w: Win = {
      url: u,
      focus: async () => (focused.push(u), w),
      navigate: async (to) => (navigated.push(`${u} -> ${to}`), w),
    };
    return w;
  });
  const self = {
    location: new URL("https://books.example.com/sw.js?v=test"),
    addEventListener: (type: string, fn: (e: unknown) => void) => (listeners[type] = fn),
    clients: {
      matchAll: async () => windows,
      openWindow: async (to: string) => void opened.push(to),
    },
  };
  const code = readFileSync(path.join(process.cwd(), "public/sw.js"), "utf-8");
  runInNewContext(code, { self, caches: {}, URL });
  let done: Promise<unknown> = Promise.resolve();
  listeners.notificationclick?.({
    notification: { close: () => {}, data: { url } },
    waitUntil: (p: Promise<unknown>) => (done = p),
  });
  await done;
  return { navigated, focused, opened };
}

describe("a clicked notification", () => {
  it("opens its page in a new window and leaves the open ones as they are", async () => {
    const r = await click("/invoices/7", [
      "https://books.example.com/invoices/5/edit",
      "https://books.example.com/timer",
    ]);
    expect(r.navigated).toEqual([]);
    expect(r.opened).toEqual(["https://books.example.com/invoices/7"]);
  });

  it("brings forward a window already on that page", async () => {
    const r = await click("/invoices/7", [
      "https://books.example.com/timer",
      "https://books.example.com/invoices/7",
    ]);
    expect(r.focused).toEqual(["https://books.example.com/invoices/7"]);
    expect(r.navigated).toEqual([]);
    expect(r.opened).toEqual([]);
  });

  it("never leaves the site", async () => {
    const r = await click("https://elsewhere.example.net/", []);
    expect(r.opened).toEqual(["https://books.example.com/"]);
  });
});

describe("activating a new service worker", () => {
  it("deletes older shell caches, including the ones named before the rename to BosBooks", async () => {
    const listeners: Record<string, (e: unknown) => void> = {};
    const deleted: string[] = [];
    const self = {
      location: new URL("https://books.example.com/sw.js?v=test"),
      addEventListener: (type: string, fn: (e: unknown) => void) => (listeners[type] = fn),
      clients: { claim: async () => undefined },
    };
    const caches = {
      keys: async () => [
        "bosbooks-shell-test",
        "bosbooks-shell-old",
        "freshbos-shell-old",
        "other",
      ],
      delete: async (k: string) => (deleted.push(k), true),
    };
    const code = readFileSync(path.join(process.cwd(), "public/sw.js"), "utf-8");
    runInNewContext(code, { self, caches, URL });
    let done: Promise<unknown> = Promise.resolve();
    listeners.activate?.({ waitUntil: (p: Promise<unknown>) => (done = p) });
    await done;
    expect(deleted.sort()).toEqual(["bosbooks-shell-old", "freshbos-shell-old"]);
  });
});
