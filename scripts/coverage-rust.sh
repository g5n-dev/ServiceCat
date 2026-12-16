#!/usr/bin/env bash
# Bash 3.2+, Python 3.7+ and rustup component add llvm-tools-preview.
# Instrument the workspace crate only. Keep all third-party builds untouched.
set -euo pipefail
if [[ "${SERVICECAT_COVERAGE_WRAPPER:-}" == 1 ]]; then
  exec "$@" -C instrument-coverage
fi

cd "$(dirname "$0")/../voice"
check=0
if [[ $# -eq 1 && "$1" == --check ]]; then
  check=1
  set -- --include-ignored
fi
if [[ $# -gt 1 || ( $# -eq 1 && "${1:-}" != --include-ignored ) ]]; then
  echo 'Usage: bash scripts/coverage-rust.sh [--include-ignored | --check]' >&2
  exit 2
fi
host=$(rustc -vV | sed -n 's/^host: //p')
llvm="$(rustc --print sysroot)/lib/rustlib/$host/bin"
if [[ ! -x "$llvm/llvm-cov" || ! -x "$llvm/llvm-profdata" ]]; then
  echo 'Install coverage tools with rustup component add llvm-tools-preview' >&2
  exit 1
fi
export CARGO_TARGET_DIR="$PWD/target/coverage"
export RUSTC_WORKSPACE_WRAPPER="$PWD/../scripts/coverage-rust.sh"
export SERVICECAT_COVERAGE_WRAPPER=1
mkdir -p "$CARGO_TARGET_DIR"
run=$(mktemp -d "$CARGO_TARGET_DIR/run.XXXXXXXX")
trap 'rm -rf "$run"' EXIT

# Capture the exact binaries from this build, never globs of cached artifacts.
# Use distinct profiles for each test process and its loopback servers.
export LLVM_PROFILE_FILE="$run/%p-%m.profraw"
bash ../scripts/rust.sh test --locked --tests --message-format=json-render-diagnostics -- "$@" |
  tee "$run/build.log" | awk '!/^\{"reason":/'
"$llvm/llvm-profdata" merge -sparse "$run"/*.profraw -o "$run/merged.profdata"

# Use the service binary's executable lines as the denominator. Only add
# unit-test hits on those lines, so even inline cfg(test) modules are excluded.
# Count distinct LCOV (source, DA line) pairs: LLVM's LF summary can count
# one source line multiple times for overlapping functions and closures.
python3 - "$llvm/llvm-cov" "$run" "$check" <<'PY'
import json
import subprocess
import sys
from pathlib import Path

cov = sys.argv[1]
run = Path(sys.argv[2])
objects = {}
for line in (run / "build.log").read_text().splitlines():
    if not line.startswith('{"reason":'):
        continue
    artifact = json.loads(line)
    if (artifact["reason"] == "compiler-artifact"
            and artifact["target"]["name"] == "servicecat-voice"
            and artifact["executable"]):
        objects[artifact["profile"]["test"]] = artifact["executable"]
if set(objects) != {True, False}:
    sys.exit("Missing coverage binaries for the service or unit tests")

def coverage(binary):
    data = subprocess.check_output([
        cov, "export", binary, "--format=lcov",
        "--instr-profile=" + str(run / "merged.profdata"),
        "--sources", str(Path("src").resolve()),
    ], text=True)
    files = {}
    for record in data.splitlines():
        if record.startswith("SF:"):
            path = Path(record[3:]).resolve().relative_to(Path.cwd())
            counts = {}
            if path.parts[0] == "src" and path.suffix == ".rs" and not path.name.endswith("_tests.rs"):
                files[path] = counts
        elif record.startswith("DA:"):
            line, hits, *_ = record[3:].split(",")
            counts[int(line)] = int(hits)
    return files

service = coverage(objects[False])
unit = coverage(objects[True])
if not any(service.get(Path("src/main.rs"), {}).values()):
    sys.exit("No service profile. Ensure the CARGO_BIN_EXE child exits gracefully during stream tests.")
if not any(any(lines.values()) for lines in unit.values()):
    sys.exit("No unit-test profile")

def ranges(numbers):
    groups = []
    for n in numbers:
        if not groups or n != groups[-1][1] + 1:
            groups.append([n, n])
        else:
            groups[-1][1] = n
    return ", ".join(str(a) if a == b else f"{a}-{b}" for a, b in groups) or "-"

print("\nvoice/src line coverage (unit tests + loopback service)")
print("Distinct production lines only. Excludes inline and separate tests.")
print(f"{'File':<24} {'Hit':>6} {'Lines':>6} {'Coverage':>9}   Uncovered lines")
total = hits = child_hits = 0
lcov = []
for path, lines in sorted(service.items()):
    counts = {n: count + unit.get(path, {}).get(n, 0) for n, count in sorted(lines.items())}
    if not counts:
        continue
    missed = [n for n, count in counts.items() if count == 0]
    found = len(counts)
    hit = found - len(missed)
    total += found
    hits += hit
    child_hits += sum(value > 0 for value in lines.values())
    print(f"{str(path):<24} {hit:6} {found:6} {hit/found:9.2%}   {ranges(missed)}")
    lcov.append(f"SF:{path.resolve()}")
    lcov.extend(f"DA:{n},{count}" for n, count in counts.items())
    lcov.extend([f"LF:{found}", f"LH:{hit}", "end_of_record"])
print(f"{'TOTAL':<24} {hits:6} {total:6} {hits/total:9.2%}")
print(f"Loopback child: {child_hits} lines hit. Unit tests cover {hits - child_hits} additional lines.")
report = run / "lcov.info"
report.write_text("\n".join(lcov) + "\n")
report.replace(run.parent / "lcov.info")
print("LCOV: voice/target/coverage/lcov.info")
if sys.argv[3] == "1" and hits != total:
    sys.exit(f"Coverage gate failed: {total - hits} executable production lines not covered.")
PY
