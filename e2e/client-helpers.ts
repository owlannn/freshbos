import type { Browser } from "@playwright/test";

/**
 * A signed-out browser for a client, at a network address of its own. The client portal allows five
 * sign-in requests per address in 15 minutes, which a full run's clients would use up from one
 * address. Cloudflare gives the Worker the address in CF-Connecting-IP, and the local runtime passes
 * the header through, so each context sends a random private (10.x) address.
 */
export async function clientFromOwnAddress(browser: Browser) {
  const octet = () => 1 + Math.floor(Math.random() * 254);
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    extraHTTPHeaders: { "CF-Connecting-IP": `10.${octet()}.${octet()}.${octet()}` },
  });
  return { context, page: await context.newPage() };
}
