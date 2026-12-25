"""Build a private BQ test fixture and term vectors in an operator-specified scratch directory."""
import hashlib
import json
from pathlib import Path
import sys
import unicodedata
import urllib.request

import numpy as np
import pyarrow.parquet as parquet
from sklearn.feature_extraction.text import CountVectorizer
from sklearn.utils.extmath import randomized_svd

REV = "3b4fd209dbf361fa5be8344772729b93ca6af5b7"
FILES = {
    "train": "6af7ae522530a77eb4e114a02e307a2ed9edfb3beb39aefc86809d90600402c2",
    "validation": "7cd481043e1bc5114299504a46f4d98e942bd581ccd31a3cc048fae905ddc9ac",
    "test": "b72be88831b9ab8cd89d6d235b734439e409150028763de13f6b740d243693a9",
}


def read_split(root, split):
    path = root / ("bq-" + split + ".parquet")
    if not path.is_file():
        url = f"https://huggingface.co/datasets/mteb/BQ/resolve/{REV}/data/{split}-00000-of-00001.parquet"
        with urllib.request.urlopen(url, timeout=60) as response:
            path.write_bytes(response.read(8_000_000))
    if hashlib.sha256(path.read_bytes()).hexdigest() != FILES[split]:
        raise ValueError("Dataset checksum mismatch: " + split)
    table = parquet.read_table(path).to_pydict()
    return list(zip(table["sentence1"], table["sentence2"], table["score"]))


def clean(text):
    return "".join(c for c in unicodedata.normalize("NFKC", text).lower() if c.isalnum())


def learn(pairs):
    # The symmetric matrix counts subwords co-occurring ACROSS paraphrases,
    # not within a single question. Diagonal matches alone are not evidence.
    a, b = zip(*[(clean(x), clean(y)) for x, y, score in pairs if score == 1])
    features = CountVectorizer(analyzer="char", ngram_range=(1, 3), binary=True,
                               min_df=10, max_features=4096, dtype=np.float64)
    X = features.fit_transform(a + b)
    M = X[:len(a)].T @ X[len(a):]
    M = M + M.T
    M.setdiag(0)
    M.eliminate_zeros()
    w = np.maximum(np.asarray(M.sum(axis=1)).reshape(-1), 1) ** -0.65
    M = M.multiply(w).T.multiply(w).tocsr()
    U, S, _ = randomized_svd(M, n_components=96, n_iter=6, random_state=2026)
    V = U[:, 1:] * np.sqrt(S[1:])
    vocab = features.get_feature_names_out()
    V /= np.maximum(1e-9, np.linalg.norm(V, axis=1, keepdims=True))
    return {token: v.round(6).tolist() for token, v in zip(vocab, V) if np.linalg.norm(v) > 0.9}


def main(root):
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    train = read_split(root, "train")
    model = learn(train)
    seen = {clean(q) for a, b, _ in train for q in (a, b)}
    # Never tune on a normalized sentence seen in training, or report a test
    # case for which either sentence appeared in the validation split.
    for split in ("validation", "test"):
        rows = read_split(root, split)
        keep = []
        for a, b, score in rows:
            x, y = clean(a), clean(b)
            if x and y and x != y and x not in seen and y not in seen and len(b) <= 100:
                keep.append([a, b, score])
                seen.update((x, y))
        seen.update(clean(q) for a, b, _ in rows for q in (a, b))
        (root / (split + ".json")).write_text(json.dumps(keep, ensure_ascii=False), encoding="utf-8")
    package = {"version": 1, "threshold": 0.9, "vectors": model}
    (root / "vectors.json").write_text(json.dumps(package, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
