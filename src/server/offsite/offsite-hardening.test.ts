/**
 * Off-site backups and other outbound calls: the S3 client sends only to public addresses, never
 * follows a redirect, caps what it reads and passes on only a short error code and message;
 * "Test connection" sends the saved secret only to the saved destination; answers from webhooks
 * and FreshBooks are read up to a cap; a backup header can't ask for endless PBKDF2 rounds.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { FreshBooksClient } from "../freshbooks/client";
import { BodyTooLargeError, readBodyPrefix } from "../request-body";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import {
  BackupDecryptError,
  decryptChunks,
  HEADER_BYTES,
  MAX_PBKDF2_ITERATIONS,
} from "./encryption";
import { createS3Client, MAX_RESPONSE_BYTES, S3Error } from "./s3-client";
import { saveOffsiteConfig } from "./store";

const S3 = {
  endpoint: "https://s3.example.com",
  region: "auto",
  bucket: "books-backup",
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "secret-example-key",
};

/** A body that never ends, counting the bytes handed out. */
function endless(chunk = 1024 * 1024) {
  const state = { sent: 0 };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      state.sent += chunk;
      controller.enqueue(new Uint8Array(chunk).fill(60));
    },
  });
  return { stream, state };
}

describe("S3 client", () => {
  it("refuses a private endpoint before sending anything", async () => {
    for (const endpoint of [
      "https://10.0.0.5",
      "https://127.0.0.1",
      "https://[::1]",
      "https://169.254.169.254",
      "https://storage.internal",
    ]) {
      const calls: string[] = [];
      const client = createS3Client({ ...S3, endpoint }, async (u) => {
        calls.push(u);
        return new Response("");
      });
      await expect(client.putObject("k", new Uint8Array([1])), endpoint).rejects.toThrow(
        /isn't allowed/,
      );
      expect(calls).toEqual([]);
    }
  });

  it("refuses a host name that resolves to a private address", async () => {
    const calls: string[] = [];
    const client = createS3Client(
      S3,
      async (u) => {
        calls.push(u);
        return new Response("");
      },
      { resolve: async () => ["10.1.2.3"] },
    );
    await expect(client.putObject("k", new Uint8Array([1]))).rejects.toThrow(/private/);
    expect(calls).toEqual([]);
    const ok = createS3Client(S3, async () => new Response(""), {
      resolve: async () => ["93.184.215.14"],
    });
    await expect(ok.putObject("k", new Uint8Array([1]))).resolves.toBeUndefined();
  });

  it("never follows a redirect", async () => {
    const inits: RequestInit[] = [];
    const client = createS3Client(S3, async (_u, init) => {
      inits.push(init!);
      return new Response(null, {
        status: 307,
        headers: { location: "https://elsewhere.example" },
      });
    });
    await expect(client.putObject("k", new Uint8Array([1]))).rejects.toThrow(/redirect/);
    expect(inits[0]!.redirect).toBe("manual");
  });

  it("passes on only a short, plain error code and message", async () => {
    const client = createS3Client(
      S3,
      async () =>
        new Response(
          `<Error><Code>Access<b>Denied</b></Code><Message>No <i>way</i>\n${"x".repeat(5000)}</Message><Secret>raw</Secret></Error>`,
          { status: 403 },
        ),
    );
    const err = (await client.putObject("k", new Uint8Array([1])).catch((e) => e)) as S3Error;
    expect(err).toBeInstanceOf(S3Error);
    expect(err.code).toBeNull();
    expect(err.message).not.toContain("<");
    expect(err.message).not.toContain("raw");
    expect(err.message.length).toBeLessThan(300);
  });

  it("stops reading an answer that is too large", async () => {
    const { stream, state } = endless();
    const client = createS3Client(S3, async () => new Response(stream));
    await expect(client.listObjects("")).rejects.toThrow(/too large/);
    expect(state.sent).toBeLessThanOrEqual(MAX_RESPONSE_BYTES + 2 * 1024 * 1024);

    const { stream: getStream, state: getState } = endless();
    const getClient = createS3Client(S3, async () => new Response(getStream));
    await expect(getClient.getObject("k")).rejects.toThrow(/too large/);
    expect(getState.sent).toBeLessThanOrEqual(MAX_RESPONSE_BYTES + 2 * 1024 * 1024);
  });
});

describe("Test connection", () => {
  const apps: Array<ReturnType<typeof createTestApp>> = [];
  afterEach(() => {
    while (apps.length) apps.pop()!.close();
  });

  it("uses the saved secret only for the saved endpoint, bucket and key", async () => {
    const hosts: string[] = [];
    const t = createTestApp(
      {},
      {
        fetch: async (u) => {
          const url = new URL(u);
          if (url.host === "cloudflare-dns.com")
            return Response.json({ Status: 0, Answer: [{ type: 1, data: "93.184.215.14" }] });
          hosts.push(url.host);
          return new Response("<ListBucketResult></ListBucketResult>");
        },
      },
    );
    apps.push(t);
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    saveOffsiteConfig(t.sqlite, {
      ...S3,
      enabled: false,
      pathPrefix: "",
      passphrase: "a long backup passphrase",
      schedule: "daily",
      keepCopies: 3,
    });
    const form = { ...S3, pathPrefix: "", secretAccessKey: "" };
    for (const changed of [
      { endpoint: "https://storage.example.net" },
      { bucket: "another-bucket" },
      { accessKeyId: "AKIDOTHER" },
    ]) {
      const res = await t.request("POST", "/api/backups/offsite/test", { ...form, ...changed });
      expect(res.status, JSON.stringify(changed)).toBe(400);
      expect(res.json.error).toMatch(/secret access key/);
    }
    expect(hosts).toEqual([]);
    // The saved destination, or a typed secret: tested.
    const same = await t.request("POST", "/api/backups/offsite/test", form);
    expect(same.json.connected).toBe(true);
    const typed = await t.request("POST", "/api/backups/offsite/test", {
      ...form,
      endpoint: "https://storage.example.net",
      secretAccessKey: "typed-secret",
    });
    expect(typed.json.connected).toBe(true);
    expect(hosts).toContain("storage.example.net");
  });

  it("refuses a private endpoint", async () => {
    const t = createTestApp();
    apps.push(t);
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const res = await t.request("POST", "/api/backups/offsite/test", {
      ...S3,
      endpoint: "https://192.168.1.10",
      secretAccessKey: "typed-secret",
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/private/);
  });
});

describe("capped reads", () => {
  it("reads only the start of a long answer", async () => {
    const { stream, state } = endless(64 * 1024);
    const text = await readBodyPrefix(new Response(stream), 4000);
    expect(text.length).toBe(4000);
    expect(state.sent).toBeLessThanOrEqual(3 * 64 * 1024);
  });

  it("refuses a FreshBooks file over the limit as it's read", async () => {
    const { stream, state } = endless();
    const client = new FreshBooksClient({
      accessToken: "t1",
      ids: { accountId: "AbC1", businessId: "77", businessUuid: "uuid-77" },
      fetch: async () => new Response(stream),
    });
    await expect(
      client.download("https://files.example.com/x", { maxBytes: 5 * 1024 * 1024 }),
    ).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(state.sent).toBeLessThanOrEqual(8 * 1024 * 1024);
  });
});

describe("backup file header", () => {
  it("refuses more PBKDF2 rounds than the cap", async () => {
    const header = new Uint8Array(HEADER_BYTES);
    header.set(new TextEncoder().encode("FBOSENC1"));
    new DataView(header.buffer).setUint32(8, MAX_PBKDF2_ITERATIONS + 1);
    new DataView(header.buffer).setUint32(HEADER_BYTES - 4, 1024);
    let derived = false;
    async function* one() {
      yield header;
    }
    const run = async () => {
      for await (const _ of decryptChunks(one(), async () => {
        derived = true;
        throw new Error("should not derive");
      }));
    };
    await expect(run()).rejects.toBeInstanceOf(BackupDecryptError);
    expect(derived).toBe(false);
  });
});
