# Project site

The static page at <https://backfilllab.vercel.app>, deployed with Vercel:
`index.html` (hand-written, no build step) and `report.html`, the HTML
report of a real run of `examples/`.

## Regenerate the example report

Run it from a fresh clone in a neutral directory, so no local paths end up in
the published file (stack traces from killed backfills include file paths):

```bash
git clone https://github.com/0xuser64bit/BackfillLab.git /tmp/backfilllab
cd /tmp/backfilllab
pnpm install --frozen-lockfile
pnpm dev run examples --seed 7 --html report.html   # exits 1: four examples fail on purpose
```

Copy `report.html` here and check it for anything personal before committing.

## Deploy

```bash
cd site
vercel deploy --prod
```

The first `vercel` command links the folder to the `backfilllab` project
and writes local state that is git-ignored and never uploaded
(`.vercelignore`). `vercel.json` sets a strict Content Security Policy: the
page and the report are self-contained, load nothing from other origins and
send no requests.
