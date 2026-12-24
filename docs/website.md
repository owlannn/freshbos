# The BosBooks website

`website/` holds the project's public website: a landing page and a feature list, with a
**Try the demo** button. It's separate from the app. You don't need it to run BosBooks, and
deploying the app (`pnpm run deploy`) never deploys it.

It's plain HTML and CSS with no JavaScript and no build step, served by its own small
Cloudflare Worker named `freshbos-website` that has only static assets (no Worker code, no
bindings).

![The website's landing page](screenshots/website-home-light.webp)

```
website/
  cloudflare.config.ts   the Worker: name, compatibility date, 404 page and clean URLs
  public/                everything that's served
    index.html           landing page (/)
    features.html        every feature, grouped (/features)
    404.html             not-found page
    site.css             styles, light and dark (follows the visitor's system setting)
    screenshots/         app screenshots, light and dark, WebP
    _redirects           /demo → the public demo
    _headers             security headers and caching
  website.test.ts        checks links, images, alt text and the demo redirect (runs in pnpm test)
```

## Deploy it to workers.dev

You need a Cloudflare account and to be signed in (`pnpm exec cf auth login`). From the
repository root:

```sh
BOSBOOKS_DEMO_URL=https://freshbos-demo.<your-subdomain>.workers.dev/ pnpm run deploy:website
```

`scripts/deploy-website.mjs` copies `website/public` to `website/.cloudflare/website`, writes
`BOSBOOKS_DEMO_URL` into the copy's `/demo` rule, and deploys the copy as an assets-only Worker
called `freshbos-website`. It refuses to deploy without `BOSBOOKS_DEMO_URL`. The first deploy
creates the Worker; it's served at `https://freshbos-website.<your-subdomain>.workers.dev`. To use
your own domain, add it in the dashboard (Workers & Pages → freshbos-website → Settings → Domains &
Routes), or add `domains` to `website/cloudflare.config.ts`.

Add `--dry-run` to check the deploy without uploading anything.

## The demo URL

Every **Try the demo** link on the site points at `/demo`, and `website/public/_redirects` sends
`/demo` on to the demo. The repository keeps a placeholder there, so no account's subdomain is
committed:

```
/demo https://freshbos-demo.your-subdomain.workers.dev/ 302
```

The real address comes from `BOSBOOKS_DEMO_URL` at deploy time. `website/website.test.ts` checks
there's exactly one `/demo` rule and that no page hard-codes the address.

## Preview it locally

Any static file server works. One that maps `/features` to `features.html`, like
[`serve`](https://www.npmjs.com/package/serve), matches the deployed site:

```sh
pnpm dlx serve website/public
```

A local server doesn't apply `_redirects` or `_headers`, so `/demo` only works once deployed.

## Update the screenshots

The screenshots come from a local install filled with fictional data, never from real books:

1. Start the app on an empty database: `BOSBOOKS_PERSIST_DIR=$(mktemp -d) pnpm run dev`.
2. Fill it: `pnpm run seed:demo http://localhost:5173`, then sign in with the email and password
   it prints.
3. Take each screenshot at 1440×900, once with the system in light mode and once in dark mode
   (with agent-browser: `set viewport 1440 900`, then `set media light` / `set media dark`).
4. Convert to WebP and save as `website/public/screenshots/<name>-light.webp` and
   `<name>-dark.webp`: `cwebp -q 78 -m 6 in.png -o out.webp`.

Check every screenshot for real names, emails and amounts before you commit it.

## Wording

The brand is **BosBooks**. Mention FreshBooks only as the import source and the parity target,
and never suggest BosBooks is affiliated with it: any page that names FreshBooks also says it
isn't (the test checks).
