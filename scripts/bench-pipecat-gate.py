"""Optional, offline behavioral comparison. See docs/pipecat-comparison.md."""

import hashlib
import json
import platform
import statistics
import subprocess
import sys
import time
from pathlib import Path

import pipecat
from loguru import logger
from pipecat.frames.frames import (
    InterruptionFrame,
    LLMFullResponseStartFrame,
    UserStartedSpeakingFrame,
    UserStoppedSpeakingFrame,
    UserTurnResponseCancelFrame,
)
from pipecat.processors.frame_processor import FrameDirection
from pipecat.turns.speculation_gate import SpeculationGate

SHA = "a354ccace26507d6b9d7f6602e6c38562ae79703"
ROOT = Path(__file__).resolve().parents[1]
DOWN = FrameDirection.DOWNSTREAM
CASES = ["finalFirst", "responseFirst", "withdraw", "interrupt"]


def replay(scenario):
    gate = SpeculationGate()
    gate.process(UserStartedSpeakingFrame(), DOWN)
    gate.begin_speculation(True)
    if scenario == "finalFirst":
        gate.process(UserStoppedSpeakingFrame(), DOWN)

    # Only count the release of the candidate marker, not system events.
    marker = LLMFullResponseStartFrame()
    emitted = gate.process(marker, DOWN)
    if scenario != "finalFirst":
        if emitted:
            raise RuntimeError("Early release")
        if scenario == "interrupt":
            emitted = gate.process(InterruptionFrame(), DOWN)
        if scenario == "withdraw":
            emitted = gate.process(UserTurnResponseCancelFrame(), DOWN)
        # A delayed turn end cannot resurrect the rejected response.
        emitted += gate.process(UserStoppedSpeakingFrame(), DOWN)
    return sum(frame is marker for frame, _ in emitted)


def run(turns, batches, warmup):
    samples = {case: [] for case in CASES}
    for i in range(warmup + batches):
        for offset in range(len(CASES)):
            scenario = CASES[(i + offset) % len(CASES)]
            expected = turns if scenario in ("finalFirst", "responseFirst") else 0
            start = time.perf_counter_ns()
            total = sum(replay(scenario) for _ in range(turns))
            elapsed = time.perf_counter_ns() - start
            if total != expected:
                raise RuntimeError(f"{scenario} released {total}, expected {expected}")
            if i >= warmup:
                samples[scenario].append(round(elapsed / 1000 / turns, 3))
    return samples


def main():
    logger.remove()
    if pipecat.__version__ != "1.19.0":
        raise SystemExit("Use pipecat-ai==1.19.0 in an isolated environment")
    path = Path(pipecat.__file__).parent / "turns" / "speculation_gate.py"
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if digest != "2c72faab96a62380e9e684438f590a7892f8f1244cfa9201576bb2e4d41486de":
        raise SystemExit("Unexpected SpeculationGate source. Check the pinned release.")
    command = ["node", "--import", "tsx", "scripts/bench-pipecat-gate.ts"]
    host = json.loads(subprocess.check_output(command, cwd=ROOT))
    rows = host.pop("results")
    parameters = (host["turns"], host["batches"], host["warmup"])
    if [r["scenario"] for r in rows] != CASES or parameters != (1000, 12, 4):
        raise RuntimeError("Scenario mismatch")
    pipecat_times = run(*parameters)
    for row in rows:
        case = row["scenario"]
        expected = host["turns"] if case in ("finalFirst", "responseFirst") else 0
        if row["released"] != expected:
            raise RuntimeError("Unexpected ServiceCat release count")
        samples = {"servicecat": row.pop("samplesUs"), "pipecat": pipecat_times[case]}
        row["medianBatchMeanUs"] = {k: statistics.median(v) for k, v in samples.items()}
        row["batchMeansUs"] = samples
    report = {
        **host,
        "python": sys.version.split()[0],
        "platform": platform.machine(),
        "pipecat": pipecat.__version__,
        "pipecatRevision": SHA,
        "scope": "Fresh single-response gates, marker only. Distinct host work, no audio or network.",
        "results": rows,
    }
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
