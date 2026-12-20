# Project site

The static page at <https://backfilllab.vercel.app>, deployed with Vercel:
`index.html` (hand-written, no build step), `report.html`, the HTML
report of a real run of `examples/`, and `og.png`, the 1200×630 image link
previews show.

## Regenerate the example report

Run it from a fresh clone in a neutral directory, so no local paths end up in
the published file (stack traces from killed backfills include file paths):

```bash
git clone https://github.com/0xuser64bit/BackfillLab.git /tmp/backfilllab
cd /tmp/backfilllab
pnpm install --frozen-lockfile
pnpm dev run examples --seed 7 --html report.html   # exits 1: seven examples fail on purpose
```

Copy `report.html` here and check it for anything personal before committing.

## Deploy

The Vercel project's Root Directory is `site`, so pushes to `main` deploy
these files with no build step. Deploy manually from the repository root:

```bash
vercel deploy --prod -p backfilllab
```

`.vercelignore` keeps local Vercel state and environment files (the CLI writes
a token to one when the project is linked) out of uploads. `vercel.json` sets a
strict Content Security Policy: the page and the report are self-contained,
load nothing from other origins and send no requests.
