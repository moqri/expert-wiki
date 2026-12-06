// expert.wiki "Ask" endpoint: answers a question using only one expert's papers.
//
// POST { expert: "<slug>", question: "..." }
// POST { expert: "<slug>", mode: "review", text: "<abstract or specific aims>" }   (expert panel review)
// -> { blocks: [{ text, cites: [sourceIndex] }], sources: [{ title, journal, year, doi, pmid }] }
//
// No dependencies: paste this file into a Cloudflare Worker in the dashboard, or deploy with wrangler.
// The papers come from https://expert.wiki/<slug>/corpus.json, built by tools/build_experts.py.
// With an AI binding (see wrangler.toml) and /<slug>/embeddings.json, built by tools/build_embeddings.py,
// questions are matched to papers by meaning as well as by shared words.

const SLUG = /^[a-z]+(-[a-z]+)+$/;
const MAX_PAPERS = 40; // larger corpora are narrowed to the most relevant papers first
const SEM_SLOTS = 30; // of those, how many are picked by meaning; the rest by shared words
const EMBED_MODEL = "@cf/baai/bge-small-en-v1.5"; // same weights as tools/build_embeddings.py
const STOP = new Set("a an and are as at be by can do does for from how in is it of on or that the this to was what when which who why with you your about his her their they there these those has have had not".split(" "));

const words = (s) => (String(s).toLowerCase().match(/[a-z0-9+\-]{2,}/g) || []).filter((w) => !STOP.has(w));

function cors(env, req) {
  const origin = req.headers.get("origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "https://expert.wiki").split(",").map((s) => s.trim());
  return {
    "access-control-allow-origin": allowed.includes(origin) ? origin : allowed[0],
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    vary: "origin",
  };
}

const json = (body, status, headers) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

async function loadJson(env, path, ctx) {
  const url = `${env.SITE_URL || "https://expert.wiki"}/${path}`;
  const cache = caches.default;
  let res = await cache.match(url);
  if (!res) {
    res = await fetch(url);
    if (!res.ok) return null;
    res = new Response(res.body, res);
    res.headers.set("cache-control", "public, max-age=3600");
    ctx.waitUntil(cache.put(url, res.clone()));
  }
  return res.json();
}

// What narrow() needs to rank by meaning: the abstracts' vectors and the question embedded with the same
// model. Returns null if either is missing, and narrow() then ranks by shared words alone.
async function semantic(env, slug, question, ctx) {
  if (!env.AI) return null;
  try {
    const [emb, out] = await Promise.all([
      loadJson(env, `${slug}/embeddings.json`, ctx),
      env.AI.run(EMBED_MODEL, { text: [question], pooling: "cls" }),
    ]);
    const qvec = out?.data?.[0];
    if (!emb || !EMBED_MODEL.endsWith("/" + emb.model) || !qvec || qvec.length !== emb.dim) return null;
    return { ...decodeEmbeddings(emb), qvec };
  } catch (err) {
    console.error("embedding error", err?.message);
    return null;
  }
}

// embeddings.json holds one int8 vector per paper, base64-encoded; row i belongs to paper ids[i].
function decodeEmbeddings(emb) {
  const bin = atob(emb.vectors);
  const vecs = new Int8Array(bin.length);
  for (let i = 0; i < bin.length; i++) vecs[i] = bin.charCodeAt(i);
  return { vecs, dim: emb.dim, row: new Map(emb.ids.map((id, i) => [id, i])) };
}

// Keep the papers most relevant to the question. Without `sem`: the papers that share the most words
// with it (simple BM25-style score). With `sem`: the SEM_SLOTS papers closest in meaning, so a question
// in everyday words finds papers written in technical words, then the best word matches.
function narrow(papers, question, sem) {
  if (papers.length <= MAX_PAPERS) return papers;
  const q = words(question);
  const docs = papers.map((p) => words(`${p.title} ${p.title} ${p.abstract || ""}`));
  const df = {};
  docs.forEach((d) => new Set(d).forEach((w) => (df[w] = (df[w] || 0) + 1)));
  const scored = papers.map((p, i) => {
    let s = 0;
    for (const w of q) {
      const tf = docs[i].filter((x) => x === w).length;
      if (tf) s += Math.log(1 + papers.length / df[w]) * (tf / (tf + 1.5));
    }
    return { p, s, i };
  });
  scored.sort((a, b) => b.s - a.s || a.i - b.i);
  if (!sem) return scored.slice(0, MAX_PAPERS).map((x) => x.p);

  const { vecs, dim, row, qvec } = sem;
  const byMeaning = [];
  papers.forEach((p, i) => {
    const r = row.get(p.id);
    if (r === undefined) return; // no vector yet: the paper can still get in by words
    let s = 0;
    for (let j = 0, o = r * dim; j < dim; j++) s += vecs[o + j] * qvec[j];
    byMeaning.push({ p, s, i });
  });
  byMeaning.sort((a, b) => b.s - a.s || a.i - b.i);
  const picked = new Set(byMeaning.slice(0, SEM_SLOTS).map((x) => x.p));
  // Fill the remaining places with word matches, then with whatever ranks next.
  for (const x of [...scored.filter((x) => x.s > 0), ...byMeaning, ...scored]) {
    if (picked.size >= MAX_PAPERS) break;
    picked.add(x.p);
  }
  return [...picked];
}

// Expert panel review: critique a submitted abstract or proposal against one expert's published findings.
function reviewPrompt(corpus) {
  return `You are one reviewer on an expert panel at expert.wiki. You review a submitted abstract, manuscript summary or grant aims ` +
    `using only the published papers of ${corpus.expert} (${corpus.affiliation}), attached as documents (title and abstract of each). Rules:\n` +
    `- Judge the submission only against what the attached papers report. Cite them for every point. Do not use general knowledge.\n` +
    `- Attribute findings to the papers ("A 2012 DIAN study reported..."), never write as ${corpus.expert} or state their personal opinion.\n` +
    `- Use these headings, each followed by one to three short points, and omit a heading if the papers give nothing for it:\n` +
    `  Consistent with published findings\n  In tension with published findings\n  Relevant evidence the submission could use\n` +
    `- If the papers do not bear on the submission, say so in one sentence and stop.\n` +
    `- Scientific, measured tone. Under about 220 words. No overall score.`;
}

export default {
  async fetch(req, env, ctx) {
    const h = cors(env, req);
    if (req.method === "OPTIONS") return new Response(null, { headers: h });
    if (req.method !== "POST") return json({ error: "POST only" }, 405, h);

    if (env.LIMITER) {
      const ip = req.headers.get("cf-connecting-ip") || "anon";
      const { success } = await env.LIMITER.limit({ key: ip });
      if (!success) return json({ error: "Too many questions. Please wait a minute." }, 429, h);
    }

    let body;
    try { body = await req.json(); } catch { return json({ error: "Bad JSON" }, 400, h); }
    const slug = String(body.expert || "");
    const review = body.mode === "review";
    const question = String((review ? body.text : body.question) || "").trim().slice(0, review ? 8000 : 600);
    if (!SLUG.test(slug) || !question) return json({ error: review ? "Need expert and text" : "Need expert and question" }, 400, h);

    const corpus = await loadJson(env, `${slug}/corpus.json`, ctx);
    if (!corpus) return json({ error: "Unknown expert" }, 404, h);
    const all = corpus.papers.filter((p) => p.abstract);
    // Review text is long and already in the papers' vocabulary, so shared words are enough there.
    const sem = !review && all.length > MAX_PAPERS ? await semantic(env, slug, question, ctx) : null;
    const papers = narrow(all, question, sem);

    const documents = papers.map((p, i) => ({
      type: "document",
      source: { type: "text", media_type: "text/plain", data: `${p.title}\n\n${p.abstract}` },
      title: `${p.first_author}${p.n_authors > 1 ? " et al." : ""} ${p.year}, ${p.journal}`,
      citations: { enabled: true },
      ...(i === papers.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
    }));

    const system = review ? reviewPrompt(corpus) :
      `You answer questions on expert.wiki using only the published papers of ${corpus.expert} (${corpus.affiliation}), ` +
      `which are attached as documents (title and abstract of each). Rules:\n` +
      `- Use only what the attached papers say. Cite them for every factual point.\n` +
      `- Describe findings as what the papers or studies report ("A 2025 study found..."), never as ${corpus.expert}'s personal opinion or advice, and never speak as ${corpus.expert}.\n` +
      `- If the papers do not address the question, say so plainly in one or two sentences and suggest what they do cover. Do not fill gaps from general knowledge.\n` +
      `- Write for a general reader: plain words, short paragraphs, numbers where the papers give them. Keep it under about 200 words.\n` +
      `- Do not give personal medical advice; for decisions about care, suggest talking with a clinician.`;

    let msg;
    try {
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": env.ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "server-side-fallback-2026-07-01",
        },
        body: JSON.stringify({
          model: env.MODEL || "claude-opus-5-5",
          max_tokens: 2000,
          fallbacks: "default",
          output_config: { effort: env.EFFORT || "low" },
          system,
          messages: [{ role: "user", content: [...documents, { type: "text", text: review ? `Submission to review:\n\n${question}` : question }] }],
        }),
      });
      if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 300)}`);
      msg = await r.json();
    } catch (err) {
      console.error("anthropic error", err?.message);
      return json({ error: "Answer service unavailable" }, 502, h);
    }
    if (msg.stop_reason === "refusal") {
      return json({ blocks: [{ text: "This question can't be answered here. Try asking about the research itself.", cites: [] }], sources: [] }, 200, h);
    }

    const blocks = [];
    for (const b of msg.content) {
      if (b.type !== "text") continue;
      const cites = [...new Set((b.citations || []).map((c) => c.document_index).filter((n) => Number.isInteger(n)))];
      blocks.push({ text: b.text, cites });
    }
    const sources = papers.map((p) => ({ title: p.title, journal: p.journal, year: p.year, doi: p.doi, pmid: p.pmid }));
    return json({ blocks, sources }, 200, h);
  },
};
