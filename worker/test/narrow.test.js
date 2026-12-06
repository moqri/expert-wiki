// Retrieval test for issue #89: a question in everyday words should find the same papers as the
// technical version. Run from the repo root or from worker/:  node --test
//
// Reads the built /henrik-zetterberg/corpus.json and embeddings.json. The Worker embeds the question
// with Workers AI; here the two question vectors come from question_vectors.json, made with the same
// model by:  python3 tools/build_embeddings.py --questions worker/test/question_vectors.json
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const read = (path) => fs.readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

// index.js has no named exports (it can be pasted into the Cloudflare dashboard as it is),
// so run it in a sandbox and pick out the functions under test.
const sandbox = vm.createContext({ atob });
vm.runInContext(read("worker/src/index.js").replace(/^export default/m, "const worker =") +
  "\n;globalThis.api = { narrow, decodeEmbeddings, MAX_PAPERS };", sandbox);
const { narrow, decodeEmbeddings, MAX_PAPERS } = sandbox.api;

const papers = JSON.parse(read("henrik-zetterberg/corpus.json")).papers.filter((p) => p.abstract);
const embeddings = decodeEmbeddings(JSON.parse(read("henrik-zetterberg/embeddings.json")));
const vectors = Object.fromEntries(JSON.parse(read("worker/test/question_vectors.json")).questions.map((q) => [q.question, q.vector]));

// The two questions from issue #89.
const EVERYDAY = "Does working out help prevent dementia?";
const TECHNICAL = "Does physical exercise affect Alzheimer's biomarkers?";
// The papers both should find: those whose title names exercise, physical activity or fitness.
const expected = papers.filter((p) => /exercis|physical activity|fitness/i.test(p.title));

const found = (question, sem) => {
  const picked = new Set(narrow(papers, question, sem));
  assert.equal(picked.size, MAX_PAPERS);
  return expected.filter((p) => picked.has(p)).length;
};
const withMeaning = (question) => found(question, { ...embeddings, qvec: vectors[question] });

test("the corpus has exercise papers to find", () => {
  assert.ok(expected.length >= 10, `only ${expected.length} exercise papers`);
});

test("everyday words find the exercise papers", () => {
  const n = withMeaning(EVERYDAY);
  assert.ok(n >= 0.75 * expected.length, `found ${n} of ${expected.length}`);
});

test("technical words find the exercise papers", () => {
  const n = withMeaning(TECHNICAL);
  assert.ok(n >= 0.75 * expected.length, `found ${n} of ${expected.length}`);
});

test("without embeddings it falls back to word matching", () => {
  // The state before the fix, and what the Worker does when Workers AI or embeddings.json is unavailable.
  assert.ok(found(TECHNICAL, null) >= 0.75 * expected.length);
  assert.ok(found(EVERYDAY, null) < withMeaning(EVERYDAY));
});
