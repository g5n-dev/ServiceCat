"""Report browser HTTP coverage from one or more Playwright output directories.

Run the strict browser suite with npm run verify:interactions.
To report on an existing run (with a matching Rust voice service and Ollama running):
    npm run build
    SERVICECAT_TEST_VOICE=1 SERVICECAT_TEST_OLLAMA=1 npm run e2e -- --trace on
    python3 scripts/verify-interactions.py test-results

Traces may contain test credentials. This report reads only the metadata needed
to classify network observations and never copies request headers or bodies.
"""

import collections
import contextlib
import io
import json
import os
import platform
import re
import socket
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path
from urllib.request import ProxyHandler, build_opener
from urllib.parse import urlsplit

# Browser operations in web/. Split client routes and actions with different effects.
matrix = {}


def add(section, method, paths):
    for path in paths.split():
        matrix[method + " /" + path] = section


for prefix, title in [("", "员工"), ("client/", "客户")]:
    add(
        title,
        "GET",
        " ".join(
            prefix + path
            for path in [
                "auth/me",
                "events",
                "sessions/:id/messages/:id/attachments/:id",
            ]
        ),
    )
    routes = ["auth/login", "auth/logout", "sessions", "models/speech"]
    if prefix:
        routes.append("auth/guest")
    actions = "messages partial interrupt takeover end"
    if prefix:
        actions += " speech"
    if not prefix:
        actions += " read pause resume call fork candidates"
    add(
        title,
        "POST",
        " ".join(
            prefix + path
            for path in routes + ["sessions/:id/" + a for a in actions.split()]
        ),
    )
add("任务", "GET", "exploration exploration/:id tasks/:id/decisions tasks/:id/fee-quote")
add("员工", "GET", "performance")
add("配置", "GET", "sql/sources")
add("模型与语音", "GET", "sim")
add("调优", "POST", "quality/frequency")
add("评测", "GET", "tau2/leaderboard race/reports race/reports/:id race/reports/:id/links")
add(
    "评测",
    "POST",
    "tau2/bindings race/gate race/run race/replay/:id race/reports/:id/outcomes/:id/regression",
)
add("任务", "POST", "exploration exploration/:id")
add("运营助手", "POST", "copilot/pair copilot/status copilot/cancel copilot/suggest")
add("管理", "GET", "tenants auth/users auth/dashboard auth/directory scim/v2/Users entry-settings usage/tokens")
add("管理", "POST", "tenants auth/users auth/directory entry-settings settings")
add("管理", "PUT", "auth/users/:id auth/dashboard")
add("管理", "PATCH", "tenants/:id")
add(
    "任务",
    "POST",
    " ".join("tasks/:id/" + a for a in "approve pause resume retry cancel receipt accept reject reconcile".split()),
)
add(
    "模型与语音",
    "POST",
    "models models/test models/discover models/transcribe models/:id/activate models/:id/deactivate interruption",
)
add("模型与语音", "PUT", "models/:id")
add("模型与语音", "DELETE", "models/:id")
add(
    "配置",
    "POST",
    "agents rules flows connections capabilities capabilities/test mcp/discover a2a/discover evaluations evaluations/run evaluations/rehearse evaluations/collect evaluations/branch preview rules/priority/apply rules/priority/preview policy versions versions/:id/rollback",
)
add(
    "配置",
    "DELETE",
    "agents/:id rules/:id flows/:id connections/:id capabilities/:id evaluations/:id",
)
add("卡片", "POST", "cards cards/:id/publish cards/:id/unpublish")
add("卡片", "DELETE", "cards/:id")
add("知识", "GET", "knowledge knowledge/review-document knowledge/index-version")
add("知识", "POST", "knowledge/search knowledge/import knowledge/pull knowledge/token")
add("知识", "DELETE", "knowledge/token")
add("知识星图", "GET", "knowledge/ontology knowledge/ontology/mentions")
add("知识星图", "POST", "knowledge/ontology/tags")
add("知识星图", "DELETE", "knowledge/ontology/tags/:id")
for entity in ("nodes", "edges"):
    endpoint = "knowledge/ontology/" + entity
    add("知识星图", "POST", endpoint)
    add("知识星图", "PUT", endpoint + "/:id")
    add("知识星图", "DELETE", endpoint + "/:id")
for scope in ["tenant", "platform"]:
    root = "knowledge/" + scope
    add("知识", "PUT", root + "/documents/:id")
    add("知识", "POST", root + "/documents/:id/withdraw " + root + "/publish")
    add("知识", "POST", root + "/documents/:id/verify")
    add("知识", "DELETE", root + "/documents/:id")
add(
    "调优",
    "POST",
    "badcases badcases/:id badcases/:id/promote badcases/:id/retest quality/review quality/compare quality/apply quality/prompts/:id/draft quality/prompts/:id/publish quality/prompts/:id/preview quality/automation quality/automation/preview quality/automation/run",
)
add("调优", "POST", "quality/discovery/settings quality/discovery/run quality/discovery/review quality/discovery/replay")
add(
    "调优",
    "GET",
    "quality/reports quality/reports/:id quality/prompts/:id quality/automation quality/discovery",
)
add(
    "挑战",
    "POST",
    "challenges challenges/:id/vote challenges/:id/resolve challenges/:id/reassign challenges/:id/close",
)
add("训练标注", "GET", "training training/:id")
add("训练标注", "POST", "training training/remove training/export training/sample")
add("挑战", "GET", "challenges challenges/stats challenges/:id")
add(
    "策略上线",
    "POST",
    " ".join(
        "quality/release/" + action
        for action in "config guide check submit approve reject cancel publish verify".split()
    ),
)
add("卡片通知", "GET", "challenges/delivery")
add(
    "卡片通知",
    "POST",
    "challenges/delivery/save challenges/delivery/delete challenges/delivery/test challenges/delivery/retry",
)
add("评测", "GET", "evidence evidence/report evidence/ontology evidence/ontology/links evidence/ontology/trace evidence/ontology/sample evidence/rules evidence/reviews")
add(
    "评测",
    "POST",
    "evidence/fetch evidence/preview evidence/import evidence/ontology evidence/remove evidence/sessions evidence/key evidence/link evidence/scan evidence/assist evidence/profiles evidence/rules/publish evidence/rules/record evidence/reviews/preview evidence/reviews/run evidence/reviews/override",
)
add("评测", "DELETE", "evidence/profiles/:id")
add(
    "偏好评测",
    "POST",
    "evidence/preference evidence/preference/vote evidence/preference/train evidence/preference/release",
)
patterns = {
    k: re.compile(k.replace(":id", "[^/]+"))
    for k in sorted(matrix, key=lambda k: k.count(":id"))
}


ui_actions = set(
    "click dblclick fill press check uncheck selectOption dragAndDrop setInputFiles "
    "keyboardPress keyboardType tap mouseClick mouseDown touchscreenTap".split()
)


def browser_steps(zipped):
    """Keep only the spec location, test name and counts, never field values."""
    calls = collections.Counter()
    title = ""
    for name in zipped.namelist():
        if not name.endswith("-trace.trace"):
            continue
        with zipped.open(name) as steps:
            for row in steps:
                if (
                    b'"type":"before"' not in row[:100]
                    and b'"type":"context-options"' not in row[:100]
                ):
                    continue
                step = json.loads(row)
                if step["type"] == "context-options":
                    title = step.get("title") or title
                elif step["type"] == "before" and step["class"] in ("Frame", "Page"):
                    calls[step["method"]] += 1
    spec, _, case = title.partition(" › ")
    return spec, case, sum(calls[k] for k in ui_actions), calls["expect"]


def collect(trace, counts, evidence, errors, scenarios):
    with zipfile.ZipFile(trace) as zipped:
        steps = [json.loads(line) for line in zipped.read("test.trace").splitlines()]
        broken = any(step["type"] == "error" for step in steps)
        counts["failed" if broken else "completed"] += 1
        # Test fixture traffic has no browser page. Each actual page (including
        # secondary customer windows) can use a separate trace network file.
        specs = sorted(
            {
                Path(frame["file"]).name
                for step in steps
                for frame in step.get("stack", [])
                if frame["file"].endswith(".spec.ts")
            }
        )
        if broken:
            errors.update(specs)
        spec, case, actions, checks = browser_steps(zipped)
        observed = set()
        for filename in zipped.namelist():
            if not filename.endswith(".network"):
                continue
            with zipped.open(filename) as data:
                for row in data:
                    item = json.loads(row)["snapshot"]
                    url = urlsplit(item["request"]["url"])
                    path = re.fullmatch(r"(?:/t/[^/]+)?/api(/.*)", url.path)
                    if not path or url.hostname != "127.0.0.1":
                        continue
                    if not item.get("pageref") or item.get("_apiRequestRef"):
                        counts["direct"] += 1
                        continue
                    # An open event stream has no final socket timing. Reject
                    # route.fulfill / abort even for a stream with HTTP 200.
                    if (
                        item.get("_wasFulfilled")
                        or item.get("_wasAborted")
                        or (
                            item.get("serverIPAddress") != "127.0.0.1"
                            and item.get("_resourceType") != "eventsource"
                        )
                    ):
                        counts["excluded"] += 1
                        continue
                    method = item["request"]["method"]
                    route = next(
                        (
                            key
                            for key, p in patterns.items()
                            if p.fullmatch(method + " " + path[1])
                        ),
                        None,
                    )
                    if not route:
                        counts["unknown"] += 1
                        continue
                    if not 200 <= item["response"]["status"] < 300:
                        continue
                    observed.add(route)
                    if not broken:
                        evidence[route].update(specs)
        scenarios.append((spec, case, broken, actions, checks, len(observed)))


def main(dirs, expected=None):
    evidence = collections.defaultdict(set)
    errors = set()
    scenarios = []
    counts = collections.Counter()
    for root in dirs:
        for trace in sorted(Path(root).rglob("trace.zip")):
            collect(trace, counts, evidence, errors, scenarios)
    covered = sum(bool(evidence[key]) for key in matrix)
    missing_assertions = [spec for spec, _, _, _, checks, _ in scenarios if not checks]
    incomplete = expected is not None and expected != len(scenarios)
    print("# 浏览器交互路径记录\n")
    if incomplete:
        print(f"**轨迹不完整，预期 {expected} 份，实际 {len(scenarios)} 份。**\n")
    if missing_assertions:
        print("未观察到页面断言的场景位置为 " + "、".join(missing_assertions) + "。\n")
    print(
        f"Chrome 轨迹共 {counts['completed'] + counts['failed']} 份，其中 {counts['failed']} 份包含测试失败。"
        f"在未报错的轨迹中，{covered}/{len(matrix)} 类页面 HTTP 请求收到 2xx。"
    )
    print(
        f"已排除 {counts['direct']} 次无页面来源的请求和 {counts['excluded']} 次模拟、中断或缺少连接证据的请求。"
        f"另有 {counts['unknown']} 次页面请求未列入清单。\n"
    )
    print(
        "按方法与路径模板统计，省略租户前缀和 /api，客户入口保留 /client。同一路径上的多个按钮、请求体、权限和错误分支合并统计。"
    )
    print(
        "表内文件用于定位调用页面的测试。路径命中不能单独证明每一项业务结果正确。WebSocket 与纯前端操作需另查场景断言。\n"
    )
    if errors:
        print("以下文件包含失败用例，需查看 Playwright 报告。\n")
        for name in sorted(errors):
            print(f"- [{name}](../tests/{name})")
        print()
    print("## 逐场景检查\n")
    print(
        "每行是一份测试轨迹。操作数统计点击、输入、选择、拖拽、按键等调用，页面断言仅统计浏览器执行的 expect。"
    )
    print(
        "请求种类按该场景中收到 2xx 的路径去重，包含页面初始化。失败场景仅在此表展示，不贡献下方的请求覆盖。\n"
    )
    print("| 结果 | 场景 | 操作数 | 页面断言 | 请求种类 | 用例 |")
    print("| --- | --- | ---: | ---: | ---: | --- |")
    for spec, case, broken, actions, checks, routes in sorted(
        scenarios, key=lambda x: (not x[2], x[0])
    ):
        filename, _, line = spec.rpartition(":")
        ref = f"[{spec}](../tests/{filename}#L{line})" if line.isdigit() else "无位置"
        status = "失败" if broken else "通过"
        title = case.replace("|", "&#124;").replace("\n", " ")
        print(f"| {status} | {title} | {actions} | {checks} | {routes} | {ref} |")
    print("\n## 浏览器请求清单\n")
    print("| 模块 | 请求 | 观察到该请求的场景文件（最多列三份） |")
    print("| --- | --- | --- |")
    for key, area in matrix.items():
        refs = sorted(evidence[key], key=lambda f: (not f.startswith("ui-"), f))[:3]
        proof = "、".join(f"[{name}](../tests/{name})" for name in refs)
        print(f"| {area} | `{key}` | {proof or '未观察到'} |")
    return bool(
        incomplete
        or missing_assertions
        or covered != len(matrix)
        or counts["failed"]
        or counts["unknown"]
    )


def free_port():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return str(listener.getsockname()[1])


@contextlib.contextmanager
def voice_service():
    """Prefer an explicit port. Otherwise isolate voice from an older running app."""
    if os.getenv("SERVICECAT_VOICE_PORT"):
        yield os.environ["SERVICECAT_VOICE_PORT"]
        return
    model = Path(os.getenv("SERVICECAT_DATA", ".data")) / "models/ggml-base.bin"
    if not model.is_file():
        sys.exit(
            "缺少本地语音模型，请运行 npm run voice:prepare 或指定 SERVICECAT_VOICE_PORT。"
        )
    args = ["bash", "scripts/rust.sh", "build", "--locked", "--release"]
    if platform.system() == "Darwin" and platform.machine() == "arm64":
        args.extend(["--features", "metal"])
    subprocess.run(args, check=True)
    port = free_port()
    local = build_opener(ProxyHandler({}))
    service = subprocess.Popen(["voice/target/release/servicecat-voice", model, port])
    try:
        for _ in range(200):
            if service.poll() is not None:
                break
            try:
                with local.open(f"http://127.0.0.1:{port}/health", timeout=1) as reply:
                    if reply.status == 200:
                        break
            except OSError:
                time.sleep(0.1)
        else:
            sys.exit("本地语音服务启动超时")
        if service.poll() is not None:
            sys.exit("本地语音服务启动失败")
        yield port
    finally:
        if service.poll() is None:
            service.terminate()
            service.wait()


def run():
    parts = int(os.getenv("SERVICECAT_E2E_SHARDS", "3"))
    if not 1 <= parts <= 8:
        sys.exit("SERVICECAT_E2E_SHARDS 取值范围为 1 到 8")
    # Keep traces and the JSON reporter's request details out of the workspace.
    with tempfile.TemporaryDirectory(
        prefix="sc-browser-"
    ) as tmp, voice_service() as voice:
        env = dict(
            os.environ,
            SERVICECAT_TEST_VOICE="1",
            SERVICECAT_TEST_OLLAMA="1",
            SERVICECAT_VOICE_PORT=voice,
            SERVICECAT_TRACE_ALL="1",
        )
        servers = []
        try:
            for i in range(1, parts + 1):
                result = Path(tmp) / f"shard-{i}.json"
                command = [
                    "node_modules/.bin/playwright",
                    "test",
                    "--forbid-only",
                    "--retries=0",
                    "--reporter=list,json",
                    f"--shard={i}/{parts}",
                    "--output",
                    str(Path(tmp) / str(i)),
                ]
                child = subprocess.Popen(
                    command,
                    env=dict(
                        env,
                        SERVICECAT_E2E_PORT=free_port(),
                        PLAYWRIGHT_JSON_OUTPUT_FILE=str(result),
                    ),
                )
                servers.append((child, result))
            failed = False
            total = 0
            for child, result in servers:
                if child.wait() or not result.is_file():
                    failed = True
                if result.is_file():
                    report = json.loads(result.read_text())
                    stats = report["stats"]
                    total += sum(
                        stats[k] for k in ("expected", "unexpected", "skipped", "flaky")
                    )
                    if (
                        report["errors"]
                        or stats["skipped"]
                        or stats["flaky"]
                        or stats["unexpected"]
                    ):
                        failed = True
        finally:
            for child, _ in servers:
                if child.poll() is None:
                    child.terminate()
                    child.wait()
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            blocked = main([tmp], total)
        message = output.getvalue()
        if failed:
            message = message.replace(
                "\n\n",
                "\n\n**Playwright 未全部通过，存在跳过、失败或运行异常。**\n\n",
                1,
            )
        path = Path("docs/interaction-coverage.md")
        path.write_text(message)
        print(message.split("## 逐场景检查")[0].strip())
        print(f"详细记录见 {path}")
        return failed or blocked


if __name__ == "__main__":
    sys.exit(
        run() if sys.argv[1:] == ["--run"] else main(sys.argv[1:] or ["test-results"])
    )
