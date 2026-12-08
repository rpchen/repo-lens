#!/usr/bin/env python3
"""Read-only final-location audit for reader-local links and delivery metadata."""
from collections import Counter
from html.parser import HTMLParser
from pathlib import Path, PurePosixPath, PureWindowsPath
from urllib.parse import unquote, urlsplit
import argparse
import hashlib
import json
import os
import sys

REF_ATTRS = ("src", "href", "data-src", "data-light", "data-dark", "data", "srcset")
SKIP_SCHEMES = {"http", "https", "mailto", "javascript", "data"}
ASCII_WHITESPACE = " \t\n\f\r"
VOID_TAGS = {
    "area", "base", "br", "col", "embed", "hr", "img", "input",
    "link", "meta", "param", "source", "track", "wbr",
}
FOREIGN_ROOTS = {"svg", "math"}
SVG_HTML_INTEGRATION_POINTS = {"foreignobject", "desc", "title"}
MATHML_HTML_ENCODINGS = {"text/html", "application/xhtml+xml"}


def ascii_strip(value):
    return value.strip(ASCII_WHITESPACE)


def normalize_url(value):
    return ascii_strip(value).replace("\t", "").replace("\n", "").replace("\r", "")


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


class Tags(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.tags = []
        self.skip = 0
        self.noscript_depth = 0
        self.ns_stack = ["html"]
        self.open_frames = []

    def _current_ns(self):
        return self.ns_stack[-1]

    def _in_html_context(self):
        return self._current_ns() == "html"

    @staticmethod
    def first_attributes(attrs):
        result = {}
        for name, value in attrs:
            if name not in result:
                result[name] = value
        return result

    def _push_frame(self, tag, attrs_dict):
        cur_ns = self._current_ns()
        is_code_or_tpl = (tag in ("script", "style")) or (tag == "template" and cur_ns == "html")
        is_noscript = tag == "noscript" and cur_ns == "html"
        pushed_ns = False
        if tag == "svg":
            self.ns_stack.append("svg")
            pushed_ns = True
        elif tag == "math":
            self.ns_stack.append("math")
            pushed_ns = True
        elif cur_ns == "svg" and tag in SVG_HTML_INTEGRATION_POINTS:
            self.ns_stack.append("html")
            pushed_ns = True
        elif cur_ns == "math" and tag == "annotation-xml":
            enc = (attrs_dict.get("encoding") or "").strip().lower()
            if enc in MATHML_HTML_ENCODINGS:
                self.ns_stack.append("html")
                pushed_ns = True
        if is_code_or_tpl:
            self.skip += 1
        if is_noscript:
            self.noscript_depth += 1
        return {
            "tag": tag,
            "is_code_or_tpl": is_code_or_tpl,
            "is_noscript": is_noscript,
            "pushed_ns": pushed_ns,
        }

    def _pop_frame(self, frame):
        if frame["is_code_or_tpl"] and self.skip:
            self.skip -= 1
        if frame["is_noscript"] and self.noscript_depth:
            self.noscript_depth -= 1
        if frame["pushed_ns"] and len(self.ns_stack) > 1:
            self.ns_stack.pop()

    def _record_start(self, tag, attrs, self_closing=False):
        attrs_dict = self.first_attributes(attrs)
        in_code_or_tpl = self.skip > 0
        in_noscript = self.noscript_depth > 0
        was_foreign = not self._in_html_context()
        frame = self._push_frame(tag, attrs_dict)
        self.tags.append((tag, attrs_dict, in_code_or_tpl, in_noscript))
        closes_immediately = (tag in VOID_TAGS and not was_foreign) or (
            self_closing and (was_foreign or tag in FOREIGN_ROOTS)
        )
        if closes_immediately:
            self._pop_frame(frame)
        else:
            self.open_frames.append(frame)

    def handle_starttag(self, tag, attrs):
        self._record_start(tag, attrs, self_closing=False)

    def handle_startendtag(self, tag, attrs):
        self._record_start(tag, attrs, self_closing=True)

    def handle_endtag(self, tag):
        if tag in VOID_TAGS and self._in_html_context():
            return
        for idx in range(len(self.open_frames) - 1, -1, -1):
            if self.open_frames[idx]["tag"] == tag:
                while len(self.open_frames) > idx:
                    self._pop_frame(self.open_frames.pop())
                break


def parse_tags_with_state(text):
    parser = Tags()
    parser.feed(text)
    parser.close()
    return parser.tags


def parse_tags(text):
    return [(tag, attrs) for tag, attrs, _, _ in parse_tags_with_state(text)]


def safe_relative(value):
    """Portable file identity: relative POSIX, no Windows drive/root or dot segments."""
    if not isinstance(value, str) or not value or "\\" in value:
        return False
    posix = PurePosixPath(value)
    windows = PureWindowsPath(value)
    if posix.is_absolute() or posix.anchor or windows.is_absolute() or windows.drive or windows.root:
        return False
    return all(part not in ("", ".", "..") for part in value.split("/"))


def within(root, target):
    try:
        target.relative_to(root)
        return True
    except ValueError:
        return False


def srcset_urls(value):
    """Yield URL tokens without splitting data-URL commas; descriptors are not validated here."""
    i = 0
    length = len(value)
    while i < length:
        while i < length and (value[i] in ASCII_WHITESPACE or value[i] == ","):
            i += 1
        if i >= length:
            return
        start = i
        while i < length and value[i] not in ASCII_WHITESPACE:
            i += 1
        token = value[start:i]
        if token.endswith(","):
            url = token.rstrip(",")
            if url:
                yield url
            continue
        url = token
        while i < length and value[i] in ASCII_WHITESPACE:
            i += 1
        depth = 0
        while i < length:
            char = value[i]
            if char == "(":
                depth += 1
            elif char == ")" and depth:
                depth -= 1
            elif char == "," and depth == 0:
                i += 1
                break
            i += 1
        if url:
            yield url


def audit(report, manifest_path=None, evidence_path=None):
    failures = []
    report = report.resolve()
    report_dir = report.parent
    raw = report.read_bytes()
    report_hash = hashlib.sha256(raw).hexdigest()
    tags_with_state = parse_tags_with_state(raw.decode("utf-8"))
    # Exclude permanently inert HTML <template>/<script>/<style> subtrees from links, bases,
    # and anchor targets; keep <noscript> reachable as JS-off fallback while excluding it from
    # JS-on active duplicate-ID checks (aligned with check-v2.mjs --check-active-ids).
    tags = [(tag, attrs) for tag, attrs, in_code_or_tpl, _ in tags_with_state if not in_code_or_tpl]
    active_ids = [
        attrs["id"]
        for _, attrs, in_code_or_tpl, in_noscript in tags_with_state
        if not in_code_or_tpl and not in_noscript and attrs.get("id")
    ]
    id_counts = Counter(active_ids)
    duplicates = sorted(value for value, count in id_counts.items() if count > 1)
    for value in duplicates:
        failures.append({"category": "anchor-duplicate", "detail": value})
    id_set = {
        attrs["id"]
        for _, attrs, in_code_or_tpl, _ in tags_with_state
        if not in_code_or_tpl and attrs.get("id")
    }
    target_id_cache = {}

    def has_fragment(id_candidates, raw_fragment):
        if raw_fragment in id_candidates:
            return True
        decoded = unquote(raw_fragment)
        return decoded in id_candidates

    def get_html_target_ids(html_path):
        key = os.path.normcase(str(html_path))
        if key not in target_id_cache:
            target_id_cache[key] = {
                a["id"]
                for _, a, in_tpl, _ in parse_tags_with_state(html_path.read_text(encoding="utf-8"))
                if not in_tpl and a.get("id")
            }
        return target_id_cache[key]

    # A base element changes every relative URL. External/unsupported bases fail closed;
    # local bases are applied before enforcing the same reportDir containment.
    base_dir = report_dir
    base_document = report
    base_ok = True
    bases = [attrs for tag, attrs in tags if tag == "base"]
    if len(bases) > 1:
        failures.append({"category": "base-multiple", "detail": "only the first base href is effective"})
    if bases:
        href = normalize_url(bases[0].get("href") or "")
        if href and not href.startswith("#"):
            parsed = urlsplit(href)
            if parsed.scheme or href.startswith("//"):
                failures.append({"category": "unsupported-base", "detail": href})
                base_ok = False
            else:
                if not parsed.path:
                    base_dir = report_dir
                    base_document = report
                else:
                    name = unquote(parsed.path)
                    target = (report_dir / name).resolve()
                    candidate = target if parsed.path.endswith("/") else target.parent
                    if not within(report_dir, candidate):
                        failures.append({"category": "base-outside-report", "detail": href})
                        base_ok = False
                    else:
                        base_dir = candidate
                        base_document = target
                    if not target.exists():
                        failures.append({"category": "asset-missing", "detail": f"base document: {target}"})
                        base_ok = False

    references = []

    def add_reference(tag, attr, value):
        value = normalize_url(value)
        if not value:
            if attr == "href":
                references.append((tag, attr, value))
            return
        if value.startswith("//") or urlsplit(value).scheme.lower() in SKIP_SCHEMES:
            return
        references.append((tag, attr, value))

    for tag, attrs in tags:
        for attr in REF_ATTRS:
            if tag == "base" and attr == "href":
                continue
            if attr == "data" and tag != "object":
                continue
            if attr not in attrs:
                continue
            value = attrs[attr]
            if value is None and attr == "href":
                value = ""
            if not isinstance(value, str):
                continue
            value = ascii_strip(value)
            normalized_value = normalize_url(value)
            if base_ok and attr == "href" and normalized_value.startswith("#"):
                value = normalized_value
                raw_fragment = value[1:]
                if not raw_fragment:
                    if base_document != report and not base_document.is_file():
                        failures.append({"category": "asset-missing", "detail": f"base document for {value}: {base_document}"})
                    continue
                if base_document != report:
                    if not base_document.is_file():
                        failures.append({"category": "asset-missing", "detail": f"base document for {value}: {base_document}"})
                    elif base_document.suffix.lower() not in (".html", ".htm"):
                        failures.append({"category": "anchor-target-unsupported", "detail": str(base_document)})
                    else:
                        target_ids = get_html_target_ids(base_document)
                        if not has_fragment(target_ids, raw_fragment):
                            failures.append({"category": "anchor-missing", "detail": value})
                elif not has_fragment(id_set, raw_fragment):
                    failures.append({"category": "anchor-missing", "detail": value})
                continue
            if attr == "srcset":
                for url in srcset_urls(value):
                    add_reference(tag, attr, url)
            else:
                add_reference(tag, attr, value)

    if base_ok:
        for tag, attr, ref in references:
            name = ref.split("#", 1)[0].split("?", 1)[0]
            if not name:
                if not base_document.is_file():
                    failures.append({"category": "asset-missing", "detail": f"base document for {ref}: {base_document}"})
                elif "#" in ref:
                    raw_fragment = ref.split("#", 1)[1]
                    if raw_fragment and base_document.suffix.lower() not in (".html", ".htm"):
                        failures.append({"category": "anchor-target-unsupported", "detail": str(base_document)})
                    elif raw_fragment:
                        target_ids = get_html_target_ids(base_document)
                        if not has_fragment(target_ids, raw_fragment):
                            failures.append({"category": "anchor-missing", "detail": ref})
                continue
            target = (base_dir / unquote(name)).resolve()
            if not within(report_dir, target):
                failures.append({"category": "asset-outside-report", "detail": f"{tag}[{attr}]={ref}"})
                continue
            if not target.is_file():
                failures.append({"category": "asset-missing", "detail": f"{tag}[{attr}]={ref}"})
                continue
            if attr == "href" and "#" in ref and target.suffix.lower() in (".html", ".htm"):
                raw_fragment = ref.split("#", 1)[1]
                if raw_fragment and not has_fragment(get_html_target_ids(target), raw_fragment):
                    failures.append({"category": "anchor-missing", "detail": ref})

    if evidence_path:
        evidence_path = evidence_path.resolve()
        evidence = json.loads(evidence_path.read_text(encoding="utf-8"))
        evidence_report = evidence.get("report")
        if not isinstance(evidence_report, str) or not evidence_report:
            failures.append({"category": "evidence-report", "detail": "missing report path"})
        elif (evidence_path.parent / evidence_report).resolve() != report:
            failures.append({"category": "evidence-report", "detail": evidence_report})
        if evidence.get("reportSha256") != report_hash:
            failures.append({"category": "evidence-report-sha256", "detail": str(evidence.get("reportSha256"))})

    manifest_root = None
    manifest_files = 0
    if manifest_path:
        manifest_path = manifest_path.resolve()
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        package = manifest.get("package")
        if not isinstance(package, str) or not package:
            failures.append({"category": "manifest-package", "detail": "missing package root"})
        else:
            manifest_root = (Path.cwd() / package).resolve()
        declared = manifest.get("report")
        report_rel = declared.get("path") if isinstance(declared, dict) else None
        if manifest_root and isinstance(declared, dict) and safe_relative(report_rel):
            report_target = (manifest_root / report_rel).resolve()
            if not within(manifest_root, report_target):
                failures.append({"category": "manifest-report-outside", "detail": report_rel})
            if report_target != report:
                failures.append({"category": "manifest-report", "detail": report_rel})
            if declared.get("sha256") != report_hash:
                failures.append({"category": "manifest-report-sha256", "detail": str(declared.get("sha256"))})
        else:
            failures.append({"category": "manifest-report-path", "detail": str(report_rel)})
        entries = manifest.get("files")
        if not isinstance(entries, list):
            failures.append({"category": "manifest-files", "detail": "files must be an array"})
            entries = []
        seen = set()
        report_key = os.path.normcase(str(report)) if manifest_root else None
        for entry in entries:
            rel = entry.get("path") if isinstance(entry, dict) else None
            if not safe_relative(rel):
                failures.append({"category": "manifest-file-path", "detail": str(rel)})
                continue
            path = (manifest_root / rel).resolve()
            key = os.path.normcase(str(path))
            if not within(manifest_root, path):
                failures.append({"category": "manifest-file-outside", "detail": rel})
                continue
            if key in seen:
                failures.append({"category": "manifest-file-duplicate", "detail": rel})
                continue
            seen.add(key)
            if path == manifest_path:
                failures.append({"category": "manifest-self-included", "detail": rel})
                continue
            if not path.is_file():
                failures.append({"category": "manifest-file-missing", "detail": rel})
                continue
            if entry.get("sha256") != sha256(path):
                failures.append({"category": "manifest-file-sha256", "detail": rel})
            if entry.get("bytes") != path.stat().st_size:
                failures.append({"category": "manifest-file-bytes", "detail": rel})
        manifest_files = len(entries)
        if report_key and report_key not in seen:
            failures.append({"category": "manifest-report-not-in-files", "detail": report_rel})

    return {
        "status": "FAIL" if failures else "PASS",
        "scope": "final-location local references and delivery metadata only",
        "report": str(report),
        "reportSha256": report_hash,
        "localReferenceAttributeCount": len(references),
        "manifestFileCount": manifest_files,
        "failures": failures,
        "limitations": [
            "Does not replace canonical v3/package checks, source semantics, native receipts or visual review",
            "Static HTML attributes only; runtime URL construction and CSS/JS dynamic dependencies require separate checks",
            "Manifest checks declared entries only, not an on-disk closure; nested HTML/CSS recursion and cross-file fragments require canonical checks",
            "srcset descriptors and data-URL contents are not validated; only reader-local file existence and path boundaries are checked",
        ],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    parser.add_argument("--manifest", type=Path)
    parser.add_argument("--evidence", type=Path)
    parser.add_argument("--json", action="store_true", help="Accepted for CLI consistency; output is always JSON")
    args = parser.parse_args()
    try:
        result = audit(args.report, args.manifest, args.evidence)
    except Exception as exc:
        result = {"status": "FAIL", "failures": [{"category": "audit-input", "detail": str(exc)}]}
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 1 if result["status"] == "FAIL" else 0


if __name__ == "__main__":
    sys.exit(main())
