#!/usr/bin/env python3
"""Build abstract embeddings for the Ask box.

    pip install sentence-transformers
    python3 tools/build_embeddings.py                      # every expert
    python3 tools/build_embeddings.py henrik-zetterberg    # one expert
    python3 tools/build_embeddings.py --questions worker/test/question_vectors.json

Writes /<slug>/embeddings.json next to corpus.json. The Worker embeds the
question with the same model and uses these to find papers by meaning
(see worker/README.md).

Run it again when papers.json changes. Abstracts that didn't change are not
embedded again.

--questions adds a "vector" to each question in the given file. The tests
use it, since they can't call Workers AI.
"""
import base64
import hashlib
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
EXPERTS = ROOT / "experts"
MODEL = "BAAI/bge-small-en-v1.5"   # must match EMBED_MODEL in worker/src/index.js
DIM = 384
SCALE = 127                        # vectors are saved as int8
MAX_PAPERS = 40                    # same as the Worker, smaller corpora need no ranking

_model = None


def embed(texts):
    """Normalized vectors, one per text."""
    global _model
    if _model is None:
        from sentence_transformers import SentenceTransformer
        _model = SentenceTransformer(MODEL)
    return _model.encode(texts, batch_size=32, normalize_embeddings=True, show_progress_bar=False)


def text_of(p):
    # same text the Worker sends to Claude
    return f"{p['title']}\n\n{p['abstract']}"


def digest(text):
    return hashlib.sha1(text.encode()).hexdigest()[:12]


def build(slug):
    papers = [p for p in json.loads((EXPERTS / slug / "papers.json").read_text()) if p.get("abstract")]
    out = ROOT / slug / "embeddings.json"
    if len(papers) <= MAX_PAPERS:
        out.unlink(missing_ok=True)
        return f"{len(papers)} abstracts, sent whole, no embeddings needed"

    # keep the old vectors for abstracts that didn't change
    old = {}
    if out.exists():
        prev = json.loads(out.read_text())
        if (prev.get("model"), prev.get("dim"), prev.get("scale")) == (MODEL.split("/")[-1], DIM, SCALE):
            rows = base64.b64decode(prev["vectors"])
            old = {h: rows[i * DIM:(i + 1) * DIM] for i, h in enumerate(prev["hashes"])}

    hashes = [digest(text_of(p)) for p in papers]
    todo = [i for i, h in enumerate(hashes) if h not in old]
    new = {}
    if todo:
        import numpy as np
        vecs = embed([text_of(papers[i]) for i in todo])
        rows = np.clip(np.rint(vecs * SCALE), -SCALE, SCALE).astype(np.int8)
        new = {hashes[i]: rows[k].tobytes() for k, i in enumerate(todo)}

    blob = b"".join(new.get(h) or old[h] for h in hashes)
    out.write_text(json.dumps({
        "model": MODEL.split("/")[-1], "pooling": "cls", "dim": DIM, "scale": SCALE,
        "ids": [p["id"] for p in papers],        # row i is paper ids[i]
        "hashes": hashes,
        "vectors": base64.b64encode(blob).decode(),   # int8, one row per paper
    }, separators=(",", ":")))
    return f"{len(papers)} abstracts, {len(todo)} embedded, {len(papers) - len(todo)} reused"


def embed_questions(path):
    data = json.loads(path.read_text())
    vecs = embed([q["question"] for q in data["questions"]])
    data["model"] = MODEL.split("/")[-1]
    for q, v in zip(data["questions"], vecs):
        q["vector"] = [round(float(x), 5) for x in v]
    path.write_text(json.dumps(data, separators=(",", ":")) + "\n")
    print(f"embedded {len(vecs)} questions in {path}")


def main():
    args = sys.argv[1:]
    if args[:1] == ["--questions"]:
        return embed_questions(pathlib.Path(args[1]))
    slugs = args or sorted(d.name for d in EXPERTS.iterdir() if (d / "papers.json").exists() and (ROOT / d.name).is_dir())
    for slug in slugs:
        print(f"/{slug}/embeddings.json  {build(slug)}")


if __name__ == "__main__":
    main()
