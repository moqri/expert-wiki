# Ask endpoint (Cloudflare Worker)

Answers visitor questions on each expert page using only that expert's
papers (`/<slug>/corpus.json`), with citations to the papers. GitHub Pages
can't hold an API key, so this small Worker does.

## Deploy once (about 5 minutes)

1. Create a free Cloudflare account, then on your computer:

   ```sh
   cd worker
   npm install
   npx wrangler login
   npx wrangler secret put ANTHROPIC_API_KEY   # paste a key from console.anthropic.com
   npx wrangler deploy
   ```

   The last command prints a URL like `https://expert-wiki-ask.<you>.workers.dev`.

2. Put that URL in `experts/site.yaml` as `ask_endpoint`, run
   `python3 tools/build_experts.py`, and commit. Until then the ask box
   searches the papers in the browser instead.

3. Set a monthly spend limit for the key's workspace in the Anthropic Console
   (Settings, Limits), so a traffic spike can't run up a bill.

## Settings (`wrangler.toml`)

- `MODEL`: `claude-opus-5-5` by default. `claude-haiku-5-5` is far cheaper
  per question if traffic grows.
- `EFFORT`: `low` keeps answers fast.
- `LIMITER`: 8 questions per minute per visitor.
- `ALLOWED_ORIGINS`: sites allowed to call it.
- `AI`: the Workers AI binding that embeds each question (see below).

Expert pages with more than 40 papers send the 40 most relevant abstracts
for each question.

## Matching questions by meaning

A question in everyday words ("does working out help?") shares few words
with abstracts written in technical ones ("physical exercise",
"cardiorespiratory fitness"). So the 40 abstracts are picked by meaning as
well as by shared words:

1. `python3 tools/build_embeddings.py` writes `/<slug>/embeddings.json`, one
   vector per abstract, for every expert with more than 40 abstracts. It
   needs `pip install sentence-transformers`. Run it after `papers.json`
   changes and commit the result; unchanged abstracts are reused.
2. The Worker embeds the question with the same model
   (`@cf/baai/bge-small-en-v1.5`) through
   [Workers AI](https://developers.cloudflare.com/workers-ai/platform/pricing/),
   which the free plan includes. It sends Claude the 30 abstracts closest in
   meaning, then the best word matches.

If the `AI` binding or an expert's `embeddings.json` is missing, the Worker
picks by shared words alone, as it did before. `npm test` checks this on the
two questions from issue #89.

## Expert panel review (`/review/`)

The same Worker serves the review page. A request with
`{ expert, mode: "review", text }` returns a cited review of the submitted
abstract or aims, drawn only from that expert's papers. The page sends one
request per chosen expert (up to four). After changing `src/index.js`, run
`npx wrangler deploy` again. Until then the review page shows the most
relevant passages from each expert's papers instead.
