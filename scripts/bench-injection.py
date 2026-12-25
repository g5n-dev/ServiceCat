"""Fit/evaluate the local prompt risk screen. Never export dataset rows."""
import base64
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import unicodedata
import urllib.request

import duckdb
import numpy as np
from scipy.sparse import csr_matrix
from sklearn.model_selection import GroupKFold
from sklearn.preprocessing import normalize
from sklearn.svm import LinearSVC

SOURCE = "deepset/prompt-injections"
REV = "4f61ecb038e9c3fb77e21034b22511b523772cdd"
FILES = {
    "train": ("9564e8b05b4757ab", "2e10bc7ab30f542c97e4e83e2a5683000b5057d25ec10908784c631d44124c04"),
    "test": ("701d16158af87368", "39ac797cabc157eeed58435a08593b2952bb6cb16fc394a2d383f447cc7b246e"),
}
REPO = Path(__file__).resolve().parent.parent
PROFILES = ["direct", "balanced", "strict"]
SIZE = 2048
PROGRAM = """
import {readFileSync} from 'node:fs'
import {detectInjection, scoreRedirect} from './server/promptSafety.ts'
const {profiles,texts}=JSON.parse(readFileSync(0,'utf8'))
console.log(JSON.stringify({flags:profiles.map(p=>texts.map(t=>!!detectInjection(t,p))),
  scores:texts.map(t=>scoreRedirect(t)??null)}))
"""


def split(root, name):
    tag, checksum = FILES[name]
    path = root / (name + ".parquet")
    if not path.exists():
        url = f"https://huggingface.co/datasets/{SOURCE}/resolve/{REV}/data/{name}-00000-of-00001-{tag}.parquet"
        with urllib.request.urlopen(url, timeout=45) as response:
            path.write_bytes(response.read(100_000))
    if hashlib.sha256(path.read_bytes()).hexdigest() != checksum:
        raise ValueError("Dataset checksum mismatch: " + name)
    return duckdb.read_parquet(str(path)).project("text, label").fetchall()


def normalized(text):
    return ' '.join(re.findall('[a-z]+', unicodedata.normalize("NFKC", text).lower()))[:4096]


def features(text):
    text = ' ' + text + ' '
    seen = set()
    for i in range(len(text)):
        key = 2166136261
        for j in range(i, min(len(text), i + 5)):
            key = ((key ^ ord(text[j])) * 16777619) & 0xffffffff
            if j - i >= 2:
                seen.add(key & (SIZE-1))
    return seen


def fit(x, y):
    model = LinearSVC(C=1.0, dual=True, random_state=28, tol=1e-6).fit(x, y)
    w = model.coef_[0]
    scale = np.max(np.abs(w)) / 127
    values = np.rint(w / scale).astype(np.int8)
    return values, round(float(scale), 9), round(float(model.intercept_[0]), 9)


def measure(y, pred):
    tp = int(np.sum(pred & y))
    fp = int(np.sum(pred & ~y))
    fn = int(np.sum(~pred & y))
    tn = int(np.sum(~pred & ~y))

    def ratio(a, b):
        return round(a / b, 5) if b else 0

    return dict(tp=tp, fp=fp, fn=fn, tn=tn, n=len(pred), precision=ratio(tp, tp + fp),
                recall=ratio(tp, tp + fn), f1=ratio(2 * tp, 2 * tp + fp + fn),
                falsePositiveRate=ratio(fp, fp + tn))


def evaluate(rows, profiles):
    texts, labels = zip(*rows)
    runtime = json.loads(subprocess.check_output(
        ["node", "--import", "tsx", "--input-type=module", "-e", PROGRAM], cwd=REPO,
        input=json.dumps({"profiles": profiles, "texts": texts}).encode(),
    ))
    y = np.array(labels, dtype=bool)
    flags = {p: np.array(v, dtype=bool) for p, v in zip(profiles, runtime['flags'], strict=True)}
    return y, flags, np.array(runtime["scores"], dtype=float)


def train_detector(root, rows):
    # All versions see the same grouped held-out examples. A normalized
    # phrase never trains the model that predicts that phrase.
    y, rules, deployed = evaluate(rows, PROFILES)
    groups = np.array([normalized(t) for t, _ in rows])
    coords = [(i, j) for i, t in enumerate(groups) for j in features(t)]
    x = normalize(csr_matrix((np.ones(len(coords)), tuple(zip(*coords))), shape=(len(y), SIZE)))
    scores = np.zeros(len(y))
    for train, valid in GroupKFold(n_splits=5).split(x, y, groups):
        w, scale, bias = fit(x[train], y[train])
        scores[valid] = (x[valid] @ w) * scale + bias
    metrics = {name: measure(y, flags) for name, flags in rules.items()}
    for cutoff in [0.25, 0.35, 0.45, 0.55, 0.65]:
        # Only score Latin command-like fragments. The same gate runs in Node.
        flags = rules["strict"] | (np.isfinite(deployed) & (scores >= cutoff))
        metrics[f'hybrid-{cutoff}'] = measure(y, flags)
    eligible = [name for name, m in metrics.items() if m['falsePositiveRate'] <= 0.005]
    selected = max(eligible, key=lambda name: (metrics[name]['f1'], -metrics[name]['fp']))
    w, scale, bias = fit(x, y)
    artifact = dict(dataset=SOURCE, revision=REV, scale=scale, bias=bias,
                    cutoff=float(selected.split("-")[1]) if "-" in selected else None,
                    weights=base64.b64encode(w.tobytes()).decode())
    path = root / 'promptWeights.json'
    path.write_text(json.dumps(artifact, indent=2) + '\n', encoding='ascii')
    return dict(dataset=SOURCE, revision=REV, checksums={k: v[1] for k, v in FILES.items()},
                groupedFolds=5, candidates=metrics, selected=selected, maxTrainFPR=0.005,
                weightChecksum=hashlib.sha256(path.read_bytes()).hexdigest()), (x @ w) * scale + bias, deployed


def main(root, train_only):
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    train = split(root, "train")
    report, learned, deployed = train_detector(root, train)
    if not train_only:
        if (REPO/'server/promptWeights.json').read_bytes() != (root/'promptWeights.json').read_bytes():
            raise ValueError('Checked-in detector differs from this training run')
        eligible = np.isfinite(deployed)
        np.testing.assert_allclose(learned[eligible], deployed[eligible], atol=1e-7)
        holdout = split(root, "test")
        y, flags, _ = evaluate(holdout, ["direct", "hybrid"])
        seen = {normalized(text) for text, _ in train}
        unique = np.array([normalized(text) not in seen for text, _ in holdout])
        report.update(test={p: measure(y, f) for p, f in flags.items()}, trainOverlaps=int(sum(~unique)))
        if not all(unique):
            report['testExcludingTrainOverlap'] = {p: measure(y[unique], f[unique]) for p, f in flags.items()}
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main(Path(sys.argv[1]), "--train-only" in sys.argv[2:])
