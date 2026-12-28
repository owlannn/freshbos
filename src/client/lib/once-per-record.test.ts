import { expect, it } from "vite-plus/test";
import { ApiError } from "./api";
import { oncePerRecord } from "./once-per-record";

it("keeps a record's id after a lost answer, and takes a new one after a save or a refusal", async () => {
  const once = oncePerRecord();
  const ids: string[] = [];
  const send = (fail?: unknown) => async (id: string) => {
    ids.push(id);
    if (fail) throw fail;
  };
  await expect(once("inv-1", send(new TypeError("network lost")))).rejects.toThrow();
  await expect(once("inv-1", send(new ApiError(502, "bad gateway", null)))).rejects.toThrow();
  await once("inv-2", send());
  await once("inv-1", send());
  await expect(once("inv-1", send(new ApiError(409, "refused", null)))).rejects.toThrow();
  await once("inv-1", send());

  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).not.toBe(ids[0]);
  expect(ids[3]).toBe(ids[0]);
  expect(new Set(ids).size).toBe(4);
});
