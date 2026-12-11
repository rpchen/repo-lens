#!/usr/bin/env python3
"""Regression: original PASS, relocated stale FAIL, rebased PASS, plus URL/path edges."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile

SCRIPT = Path(__file__).with_name("delivery-audit.py")
PNG = b"\x89PNG\r\n\x1a\nfixture"


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def html(asset_prefix):
    return ("<!doctype html><html><body><h1 id=\"ok\">Report</h1>"
            "<a href=\"#ok\">top</a><img src=\"" + asset_prefix + "/light.png\" "
            "data-light=\"" + asset_prefix + "/light.png\" "
            "data-dark=\"" + asset_prefix + "/dark.png\">"
            "<picture><source srcset=\"" + asset_prefix + "/light.png 1x, " + asset_prefix + "/dark.png 2x\"></picture>"
            "<object data=\"" + asset_prefix + "/light.png\"></object>"
            "<div data=\"not-a-url\">ordinary data is not a resource</div>"
            "</body></html>")


def write_metadata(report, evidence, manifest, package_name, evidence_report):
    evidence.parent.mkdir(parents=True, exist_ok=True)
    evidence.write_text(json.dumps({"report": evidence_report, "reportSha256": sha(report)}, indent=2), encoding="utf-8")
    assets = sorted(evidence.parent.joinpath("assets").glob("*.png"))
    files = [report, evidence, *assets]
    entries = []
    package_root = manifest.parent.parent if package_name == "docs" else manifest.parent
    for path in files:
        entries.append({"path": path.relative_to(package_root).as_posix(), "sha256": sha(path), "bytes": path.stat().st_size})
    manifest.write_text(json.dumps({
        "package": package_name,
        "report": {"path": report.relative_to(package_root).as_posix(), "sha256": sha(report)},
        "files": entries,
    }, indent=2), encoding="utf-8")


def run_audit(report, cwd, metadata=True, manifest=None):
    command = [sys.executable, str(SCRIPT), str(report), "--json"]
    if manifest is not None:
        command += ["--manifest", str(manifest)]
    elif metadata:
        if report.parent.name == "docs":
            command += ["--manifest", str(report.parent / "pdlc-report/manifest.json"), "--evidence", str(report.parent / "pdlc-report/evidence.json")]
        else:
            command += ["--manifest", str(report.parent / "manifest.json"), "--evidence", str(report.parent / "evidence.json")]
    proc = subprocess.run(command, cwd=cwd, text=True, capture_output=True)
    try:
        result = json.loads(proc.stdout)
    except json.JSONDecodeError:
        raise AssertionError(f"non-JSON audit output: {proc.stdout}\n{proc.stderr}")
    return proc.returncode, result


def edge_cases(root, pool):
    edge = root / "edge"
    (edge / "assets").mkdir(parents=True)
    for name in ("light.png", "dark.png"):
        (edge / "assets" / name).write_bytes(PNG)
    report = edge / "report.html"
    checks = []

    def check(name, content, expected, category=None):
        report.write_text(content, encoding="utf-8")
        # Keep relative URLs and assets identical while subsequent cases mutate edge.
        snapshot = root / f"edge-{len(checks) + 1:03}"
        shutil.copytree(edge, snapshot)
        result = pool.submit(run_audit, snapshot / report.name, root, metadata=False)
        checks.append((name, expected, category, result))

    check("srcset-data-url", '<img src="assets/light.png" srcset="data:image/png;base64,aGVsbG8= 1x, assets/dark.png 2x">', "PASS")
    check("srcset-no-descriptor-missing", '<img srcset="assets/light.png, missing.png 2x">', "FAIL", "asset-missing")
    check("srcset-data-url-no-descriptor-missing", '<img srcset="data:image/png;base64,aGVsbG8=, missing.png 2x">', "FAIL", "asset-missing")
    check("srcset-no-descriptor-valid", '<img srcset="assets/light.png, assets/dark.png 2x">', "PASS")
    check("external-and-encoded-anchors", '<a href="HTTPS://example.com">external</a><a href="#">top</a><h1 id="中文">x</h1><a href="#%E4%B8%AD%E6%96%87">go</a><img src="assets/light.png">', "PASS")
    check("missing-anchor", '<a href="#missing">missing</a>', "FAIL", "anchor-missing")
    check("external-base", '<base href="HTTPS://example.com/"><img src="assets/light.png">', "FAIL", "unsupported-base")
    check("local-base", '<base href="assets/"><img src="light.png">', "PASS")
    check("base-without-trailing-slash", '<base href="assets"><img src="light.png">', "FAIL", "asset-missing")
    check("base-fragment-target-missing", '<base href="missing.html"><h1 id="ok">x</h1><a href="#ok">x</a>', "FAIL", "asset-missing")
    (edge / "other.html").write_text('<h1 id="ok">other</h1>', encoding="utf-8")
    check("base-fragment-other-document", '<base href="other.html"><a href="#ok">x</a>', "PASS")
    check("leading-space-fragment-missing", '<a href=" #missing">go</a>', "FAIL", "anchor-missing")
    check("leading-space-base-fragment", '<base href="missing.html"><a href=" #ok">go</a>', "FAIL", "asset-missing")
    (edge / "light.png").write_bytes(PNG)
    (edge / "assets/light.png").unlink()
    check("base-query-directory", '<base href="assets/?v=1"><img src="light.png">', "FAIL", "asset-missing")
    check("base-fragment-directory", '<base href="assets/#section"><img src="light.png">', "FAIL", "asset-missing")
    (edge / "assets/light.png").write_bytes(PNG)
    (edge / "light.png").unlink()
    (edge / "assets/ok.png").write_bytes(PNG)
    check("base-query-valid", '<base href="assets/?v=1"><img src="ok.png">', "PASS")
    check("base-query-only-missing", '<base href="missing.html"><a href="?v=1">go</a>', "FAIL", "asset-missing")
    check("base-query-fragment-missing", '<base href="missing.html"><h1 id="ok">ok</h1><a href="?v=1#ok">go</a>', "FAIL", "asset-missing")
    check("base-empty-fragment-missing", '<base href="missing.html"><a href="#">go</a>', "FAIL", "asset-missing")
    check("empty-fragment-no-base", '<a href="#">go</a>', "PASS")
    check("base-query-fragment-other-document", '<base href="other.html"><a href="?v=1#ok">go</a>', "PASS")
    check("empty-href-missing", '<base href="missing.html"><a href="">go</a>', "FAIL", "asset-missing")
    check("whitespace-href-missing", '<base href="missing.html"><a href="   ">go</a>', "FAIL", "asset-missing")
    check("empty-href-no-base", '<a href="">go</a>', "PASS")
    check("query-only-base-valid", '<base href="?v=1"><h1 id="ok">entry</h1><a href="#ok">go</a>', "PASS")
    check("query-fragment-only-base-valid", '<base href="?v=1#old"><h1 id="ok">entry</h1><a href="?v=2#ok">go</a>', "PASS")
    (edge / "other.txt").write_text("not html", encoding="utf-8")
    check("base-query-fragment-nonhtml", '<base href="other.txt"><a href="?v=1#ok">go</a>', "FAIL", "anchor-target-unsupported")
    check("boolean-href-missing", '<base href="missing.html"><a href>go</a>', "FAIL", "asset-missing")
    check("boolean-href-no-base", '<a href>go</a>', "PASS")
    check("no-href-attribute", '<a>go</a>', "PASS")
    check("unicode-nbsp-href-missing", '<a href="&#160;">go</a>', "FAIL", "asset-missing")
    check("unicode-nbsp-base-missing", '<base href="&#160;"><a href="">go</a>', "FAIL", "asset-missing")
    check("percent-nbsp-href-missing", '<a href="%C2%A0">go</a>', "FAIL", "asset-missing")
    check("percent-nbsp-base-missing", '<base href="%C2%A0"><a href="">go</a>', "FAIL", "asset-missing")
    (edge / "\u00a0").write_bytes(PNG)
    check("unicode-nbsp-href-valid", '<a href="&#160;">go</a>', "PASS")
    check("unicode-nbsp-srcset-valid", '<img srcset="&#160; 1x">', "PASS")
    check("duplicate-href-first-missing", '<a href="missing.html" href="">go</a>', "FAIL", "asset-missing")
    check("duplicate-src-first-missing", '<img src="missing.png" src="">', "FAIL", "asset-missing")
    check("duplicate-base-first-missing", '<base href="missing.html" href=""><a href>', "FAIL", "asset-missing")
    check("duplicate-href-first-empty", '<a href="" href="missing.html">go</a>', "PASS")
    check("duplicate-src-first-empty", '<img src="" src="missing.png">', "PASS")
    check("duplicate-base-standalone-missing", '<base href="missing.html" href="">', "FAIL", "asset-missing")
    (edge / "ok.png").write_bytes(PNG)
    check("control-tab-path-valid", '<img src="ok&#9;.png">', "PASS")
    check("control-lf-path-valid", '<img src="ok&#10;.png">', "PASS")
    check("control-cr-path-valid", '<img src="ok&#13;.png">', "PASS")
    check("control-tab-fragment-missing", '<h1 id="a&#9;b"></h1><a href="#a&#9;b">go</a>', "FAIL", "anchor-missing")
    check("control-lf-fragment-missing", '<h1 id="a&#10;b"></h1><a href="#a&#10;b">go</a>', "FAIL", "anchor-missing")
    check("control-tab-fragment-valid", '<h1 id="ab"></h1><a href="#a&#9;b">go</a>', "PASS")
    (edge / "encoded.png").write_bytes(PNG)
    check("percent-tab-path-data", '<img src="encoded%09.png">', "FAIL", "asset-missing")
    check("srcset-tab-descriptor-missing", '<img srcset="missing.png&#9;1x">', "FAIL", "asset-missing")
    check("srcset-tab-descriptor-valid", '<img srcset="ok.png&#9;1x">', "PASS")
    check("srcset-lf-descriptor-valid", '<img srcset="ok.png&#10;1x">', "PASS")
    check("srcset-cr-descriptor-valid", '<img srcset="ok.png&#13;1x">', "PASS")
    check("ordinary-data-attribute", '<div data="not-a-url">x</div><img src="assets/light.png">', "PASS")
    check(
        "inert-template-noscript-duplicate-id-ignored",
        '<section id="sec-1"><h2 id="h-1">Active</h2><a href="#sec-1">go</a></section>'
        '<template id="tpl-shell"><div id="sec-1">inert</div><span id="h-1">inert</span></template>'
        '<noscript id="ns-shell"><div id="sec-1">inert</div></noscript>',
        "PASS",
    )
    check(
        "active-duplicate-id-caught",
        '<section id="dup-a">1</section><section id="dup-a">2</section>',
        "FAIL",
        "anchor-duplicate",
    )
    check(
        "template-noscript-outer-shell-duplicate-caught",
        '<template id="same-shell"><p>a</p></template><noscript id="same-shell"><p>b</p></noscript>',
        "FAIL",
        "anchor-duplicate",
    )
    check(
        "foreign-svg-template-duplicate-id-caught",
        '<div id="svg-dup"></div><svg><template><g id="svg-dup"></g></template></svg>',
        "FAIL",
        "anchor-duplicate",
    )
    check(
        "svg-foreignobject-html-template-inert-ignored",
        '<div id="fo-id"></div><svg><foreignObject><template><div id="fo-id"></div></template></foreignObject></svg>',
        "PASS",
    )
    check(
        "anchor-targeting-inert-template-id-missing",
        '<a href="#only-in-tpl">bad</a><template><div id="only-in-tpl">inert</div></template>',
        "FAIL",
        "anchor-missing",
    )
    check(
        "noscript-fallback-anchor-valid",
        '<a href="#fallback">no-js</a><noscript><p id="fallback">fallback content</p></noscript>',
        "PASS",
    )
    check(
        "template-broken-refs-ignored",
        '<img src="assets/light.png"><template><img src="missing-in-tpl.png"><a href="#missing-in-tpl">x</a><base href="https://evil.example/"></template>',
        "PASS",
    )
    check("cross-file-fragment-valid", '<a href="other.html#ok">go</a>', "PASS")
    check("cross-file-fragment-missing", '<a href="other.html#no-such-id">go</a>', "FAIL", "anchor-missing")
    (edge / "other-tpl.html").write_text('<template><div id="tpl-only">inert</div></template><div id="live">ok</div>', encoding="utf-8")
    check("cross-file-fragment-template-only-missing", '<a href="other-tpl.html#tpl-only">go</a>', "FAIL", "anchor-missing")
    check("cross-file-fragment-live-valid", '<a href="other-tpl.html#live">go</a>', "PASS")
    (edge / "other-enc.html").write_text('<div id="%E6%B5%81">literal-pct</div><div id="流">decoded</div>', encoding="utf-8")
    check("cross-file-literal-percent-id-valid", '<a href="other-enc.html#%E6%B5%81">go</a>', "PASS")
    check("same-file-literal-percent-id-valid", '<div id="%E6%B5%81">lit</div><a href="#%E6%B5%81">go</a>', "PASS")

    report.write_text('<img src="assets/light.png">', encoding="utf-8")

    def outside_fixture(name):
        work = root / name
        package = work / "edge"
        shutil.copytree(edge, package)
        outside = work / "outside.txt"
        outside.write_text("outside", encoding="utf-8")
        return work, package, outside

    def check_manifest(name, work, package, paths, category):
        report = package / "report.html"
        outside = work / "outside.txt"
        manifest = package / "manifest.json"
        manifest.write_text(json.dumps({
            "package": "edge",
            "report": {"path": "report.html", "sha256": sha(report)},
            "files": [
                {"path": "report.html", "sha256": sha(report), "bytes": report.stat().st_size},
                *({"path": path, "sha256": sha(outside), "bytes": outside.stat().st_size} for path in paths),
            ],
        }), encoding="utf-8")
        result = pool.submit(run_audit, report, work, manifest=manifest)
        checks.append((name, None, category, result))

    work, package, outside = outside_fixture("win-outside")
    drive = outside.drive
    rooted = outside.as_posix()[len(drive):] if drive else outside.as_posix()
    drive_relative = f"{drive}outside.txt" if drive else "C:outside.txt"
    check_manifest("windows-outside-paths", work, package, [rooted, drive_relative], "manifest-file-path")

    work, package, outside = outside_fixture("sym-outside")
    link = package / "outside-link.txt"
    try:
        link.symlink_to(outside)
    except (OSError, NotImplementedError):
        symlink_available = False
    else:
        symlink_available = True
        check_manifest("symlink-outside", work, package, [link.name], "manifest-file-outside")
    return checks, symlink_available


def edge_results(checks, symlink_available):
    record = {}
    for name, expected, category, future in checks:
        code, result = future.result()
        categories = {failure["category"] for failure in result["failures"]}
        assert code == (0 if expected == "PASS" else 1), (name, result)
        if expected:
            assert result["status"] == expected, (name, result)
        if category:
            assert category in categories, (name, result)
        record[name] = {"status": result["status"], "categories": sorted(categories)}
    if not symlink_available:
        record["symlink-outside"] = {"status": "U", "reason": "symlink creation unavailable"}
    return record


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--work-dir", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--workers", type=int, default=min(8, os.cpu_count() or 1))
    args = parser.parse_args()
    if args.workers < 1:
        parser.error("--workers must be positive")
    workers = 1 if os.environ.get("LD_TEST_CONCURRENCY") == "1" else args.workers
    args.work_dir.mkdir(parents=True, exist_ok=True)
    record = {}
    with (tempfile.TemporaryDirectory(prefix="delivery-audit-", dir=args.work_dir) as temp,
          ThreadPoolExecutor(max_workers=workers) as pool):
        root = Path(temp)

        original = root / "original/package"
        (original / "assets").mkdir(parents=True)
        report = original / "report.html"
        report.write_text(html("assets"), encoding="utf-8")
        (original / "assets/light.png").write_bytes(PNG)
        (original / "assets/dark.png").write_bytes(PNG)
        write_metadata(report, original / "evidence.json", original / "manifest.json", "package", "report.html")
        original_result = pool.submit(run_audit, report, root / "original")

        broken = root / "broken/docs"
        assets = broken / "pdlc-report/assets"
        assets.mkdir(parents=True)
        report = broken / "report.html"
        report.write_bytes((original / "report.html").read_bytes())
        for name in ("light.png", "dark.png"):
            (assets / name).write_bytes((original / "assets" / name).read_bytes())
        (broken / "pdlc-report/evidence.json").write_bytes((original / "evidence.json").read_bytes())
        (broken / "pdlc-report/manifest.json").write_bytes((original / "manifest.json").read_bytes())
        broken_result = pool.submit(run_audit, report, root / "broken")

        fixed = root / "fixed/docs"
        assets = fixed / "pdlc-report/assets"
        assets.mkdir(parents=True)
        report = fixed / "report.html"
        report.write_text(html("pdlc-report/assets"), encoding="utf-8")
        for name in ("light.png", "dark.png"):
            (assets / name).write_bytes(PNG)
        write_metadata(report, fixed / "pdlc-report/evidence.json", fixed / "pdlc-report/manifest.json", "docs", "../report.html")
        fixed_result = pool.submit(run_audit, report, root / "fixed")
        checks, symlink_available = edge_cases(root, pool)

        code, result = original_result.result()
        assert code == 0 and result["status"] == "PASS", result
        record["original"] = result
        code, result = broken_result.result()
        categories = {failure["category"] for failure in result["failures"]}
        details = [failure["detail"] for failure in result["failures"]]
        assert code == 1 and result["status"] == "FAIL", result
        assert {"asset-missing", "evidence-report", "manifest-report"} <= categories, result
        assert any("data-dark" in detail for detail in details), result
        assert any("srcset" in detail for detail in details), result
        assert any("object[data]" in detail for detail in details), result
        record["relocated_stale"] = result

        code, result = fixed_result.result()
        assert code == 0 and result["status"] == "PASS", result
        record["relocated_rebased"] = result
        record["edge_cases"] = edge_results(checks, symlink_available)

    output = {"status": "PASS", "sequence": ["original PASS", "relocated stale FAIL", "relocated rebased PASS"], "results": record}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"status": "PASS", "sequence": output["sequence"], "edgeCases": list(record["edge_cases"]), "output": str(args.output), "workers": workers}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
