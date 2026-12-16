"""Shared, stdlib-only validation for case-local text evidence anchors."""

from __future__ import annotations

import hashlib
import json
import os
import re
from datetime import datetime
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping


RLM_LEAD_MARKER = "# RLM-distilled leads from"


def normalized(value: Any) -> str:
    text = value if isinstance(value, str) else ""
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", text)).strip()


# H-1 (reports/qwen-base.md): a capture keeps a page's links as markdown, while a quote gives the words a reader sees. The link's text
# is the source's words; its target is not. The same rule as harness/pi/src/tools/quotes.ts linkText.
# An image is not visible words, so `![alt](src)` stays as it is. Spaces are spelled out because \\s differs between Python and JavaScript.
MARKDOWN_LINK = re.compile(r"(?<!!)\[([^\]\n]*)\]\((?:[^() \t\r\n]|\([^() \t\r\n]*\))*(?:[ \t]+\"[^\"\n]*\")?\)")


def link_text(text: str) -> str:
    return MARKDOWN_LINK.sub(r"\1", text)


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


FALLBACK_OUTCOMES = {"succeeded", "failed", "not_attempted"}


def fallback_outstanding(gate: Any) -> bool:
    """True when an evidence item's missing-source gate still lacks its source.

    ``fallback_required`` records that the requested source was not returned,
    so a fallback acquisition was needed; ``fallback_outcome`` records what
    that fallback produced. Only a fallback that succeeded clears the gate.
    """
    if not isinstance(gate, dict) or gate.get("fallback_required") is False:
        return False
    return not (gate.get("fallback_required") is True and gate.get("fallback_outcome") == "succeeded")


def case_evidence_path(case_dir: Path, value: Any) -> Path | None:
    """Resolve a regular artifact only within this case's research/evidence roots."""
    raw = value.strip() if isinstance(value, str) else ""
    if not raw:
        return None
    case_real = case_dir.resolve()
    roots = [(case_dir / name).resolve() for name in ("research", "evidence")]
    supplied = Path(raw).expanduser()
    candidate = supplied if supplied.is_absolute() else case_dir / supplied
    try:
        resolved = candidate.resolve()
    except OSError:
        return None
    if not resolved.is_file() or resolved.is_symlink():
        return None
    try:
        resolved.relative_to(case_real)
    except ValueError:
        return None
    return resolved if any(is_relative_to(resolved, root) for root in roots) else None


def is_relative_to(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def rlm_lead_failure(path: Path) -> str | None:
    """RLM summaries locate evidence; only their stored raw sidecars may anchor it."""
    try:
        with path.open(errors="replace") as handle:
            opening_lines = [handle.readline() for _ in range(8)]
    except OSError as exc:
        return f"cannot inspect {path.name}: {exc}"
    if any(
        line.lstrip("\ufeff").strip().startswith(RLM_LEAD_MARKER)
        for line in opening_lines
    ):
        raw = path.with_name(path.name + ".raw")
        guidance = f"; cite {raw.name} instead" if raw.is_file() else ""
        return f"{path.name} is an RLM-distilled lead file, not source evidence{guidance}"
    return None


def json_pointer(document: Any, pointer: str) -> Any:
    if pointer == "":
        return document
    if not pointer.startswith("/"):
        raise ValueError("must start with '/'")
    current = document
    for encoded in pointer[1:].split("/"):
        token = encoded.replace("~1", "/").replace("~0", "~")
        if isinstance(current, dict) and token in current:
            current = current[token]
        elif isinstance(current, list) and token.isdigit() and int(token) < len(current):
            current = current[int(token)]
        else:
            raise ValueError(f"does not resolve at {token!r}")
    return current


def source_lines(path: Path) -> list[str]:
    """The file's lines as `grep -n`, `sed -n` and the Pi read_file tool number them.

    Only a line feed ends a line; a carriage return just before it is dropped
    (CRLF files). Form feeds, vertical tabs, a lone carriage return and the
    Unicode separators stay inside the line, so pdftotext output (a form feed
    at every page break) keeps the line numbers an agent sees with grep.
    """
    with path.open(encoding="utf-8", errors="replace", newline="") as handle:
        text = handle.read()
    if text == "":
        return []
    lines = text.split("\n")
    if lines[-1] == "":
        lines.pop()
    return [line[:-1] if line.endswith("\r") else line for line in lines]


def legacy_source_lines(path: Path) -> list[str]:
    """The numbering anchors used before ``source_lines``: Python's universal
    newlines and ``str.splitlines()``, where a form feed, vertical tab, file or
    group separator, NEL or Unicode line separator also ends a line."""
    return path.read_text(errors="replace").splitlines()


def selected_source_texts(path: Path, source_ref: dict[str, Any]) -> tuple[list[str], str | None]:
    """Every text a source_ref may select: the ``source_lines`` selection
    first, then, for a line range, the selection under the legacy numbering
    when it differs. An anchor recorded before the numbering changed stays
    valid as long as its text matches exactly what its own numbering selects;
    no anchor is ever matched loosely."""
    pointer = source_ref.get("json_pointer")
    if isinstance(pointer, str):
        try:
            document = json.loads(path.read_text())
            value = json_pointer(document, pointer)
        except (json.JSONDecodeError, UnicodeDecodeError, OSError, ValueError) as exc:
            return [], f"JSON pointer {pointer!r} in {path.name} {exc}"
        if isinstance(value, str):
            return [value], None
        return [json.dumps(value, ensure_ascii=False, sort_keys=True)], None

    start = source_ref.get("line_start")
    end = source_ref.get("line_end")
    if not isinstance(start, int) or not isinstance(end, int) or start < 1 or end < start:
        return [], "source_ref needs a valid line_start/line_end or json_pointer"
    try:
        numberings = (source_lines(path), legacy_source_lines(path))
    except OSError as exc:
        return [], f"cannot read {path.name}: {exc}"
    candidates: list[str] = []
    for lines in numberings:
        if end <= len(lines):
            selected = "\n".join(lines[start - 1:end])
            if selected not in candidates:
                candidates.append(selected)
    if not candidates:
        return [], f"source_ref lines {start}-{end} exceed {path.name} ({len(numberings[0])} lines)"
    return candidates, None


def quote_variants(quote: Any) -> list[str]:
    """The normalized quote, then, when it differs, the quote with each literal
    \\n (the two characters a model can write for a line break, 12B r3 cc and
    gold sens4 marlow) read as a line break: the rule the passage writer uses."""
    text = quote if isinstance(quote, str) else ""
    variants = [normalized(text)]
    if "\\n" in text and normalized(text.replace("\\n", "\n")) not in variants:
        variants.append(normalized(text.replace("\\n", "\n")))
    return [variant for variant in variants if variant]


def locate_quote(path: Path, quote: Any) -> tuple[int, int] | None:
    """The one line range of ``path`` (as source_lines numbers it) that holds
    the quote, when the quote occurs exactly once in the file; otherwise None.
    The range is the smallest one, from the first to the last line the quote
    touches. A quote found as written is never retried with \\n read as a line
    break, so an ambiguous quote stays unlocated."""
    try:
        lines = source_lines(path)
    except OSError:
        return None

    def holds(start: int, end: int) -> bool:
        return wanted in reader("\n".join(lines[start:end]))

    # As written first; then with links read as their visible words, as validate_source_ref reads them.
    tries = [(wanted, normalized) for wanted in quote_variants(quote)] + [(wanted, lambda text: normalized(link_text(text))) for wanted in quote_variants(quote)]
    for wanted, reader in tries:
        whole = reader("\n".join(lines))
        first = whole.find(wanted)
        if first == -1:
            continue
        if whole.find(wanted, first + 1) != -1:
            return None
        # Holding the quote only grows with the range, so search both ends.
        low, high = 1, len(lines)
        while low < high:  # the fewest leading lines that hold it
            middle = (low + high) // 2
            low, high = (low, middle) if holds(0, middle) else (middle + 1, high)
        end = low
        low, high = 0, end - 1
        while low < high:  # the latest start that still holds it
            middle = (low + high + 1) // 2
            low, high = (middle, high) if holds(middle, end) else (low, middle - 1)
        return low + 1, end
    return None


def validate_source_ref(
    case_dir: Path,
    source_ref: Any,
    quote: Any,
) -> tuple[set[Path], list[str]]:
    if not isinstance(source_ref, dict):
        return set(), ["source_ref must be an object"]
    path = case_evidence_path(case_dir, source_ref.get("path"))
    if path is None:
        return set(), [
            f"source_ref path {source_ref.get('path')!r} does not resolve to a case-local file"
        ]
    lead_failure = rlm_lead_failure(path)
    if lead_failure:
        return {path}, [lead_failure]
    candidates, error = selected_source_texts(path, source_ref)
    if error:
        return {path}, [error]
    variants = quote_variants(quote)
    if variants and not any(wanted in normalized(text) for wanted in variants for selected in candidates for text in (selected, link_text(selected))):
        return {path}, [f"exact quote is not present in the selected source_ref from {path.name}"]
    return {path}, []


# r12 (r12-ingest-audit A3, Codex review of fix11): which evidence the
# fact-checker acquired is a runtime fact, never a model-written created_by.
# The Pi harness records each fetch in its registry (harness/pi/src/tools/
# fetch.ts factCheckerCapture), outside the case; these read the same receipt.
ACQUIRED_PATH_KEYS = ("raw_path", "downloaded_document_path", "screenshot_path", "path")


def fetch_registry(case_dir: Path) -> dict[str, Any] | None:
    """The harness's fetch registry for this case; None outside the Pi harness
    (SPOTLIGHT_HARNESS_DATA unset), {} when the harness recorded no fetch."""
    data = os.environ.get("SPOTLIGHT_HARNESS_DATA")
    if not data:
        return None
    key = hashlib.sha256(os.path.realpath(case_dir).encode("utf-8")).hexdigest()[:16]
    try:
        value = json.loads((Path(data) / "work" / "fetched" / f"{key}.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def fact_checker_capture(case_dir: Path, relative: str, registry: dict[str, Any]) -> bool:
    """A file the fact-checker fetched, unchanged since (fetch.ts factCheckerCapture)."""
    entry = registry.get(relative)
    if not isinstance(entry, dict) or entry.get("acquired_by") != "fact-checker":
        return False
    url, accessed = entry.get("url"), entry.get("accessed")
    if not isinstance(url, str) or not re.match(r"^https?://", url) or not isinstance(accessed, str):
        return False
    try:
        datetime.fromisoformat(accessed.replace("Z", "+00:00"))
    except ValueError:
        return False
    path = case_evidence_path(case_dir, relative)
    return path is not None and path.is_file() and sha256_file(path) == entry.get("sha256")


@dataclass(frozen=True)
class ItemPaths:
    """An evidence-bundle item's case files, resolved once per validation run.

    Resolving every item's paths again for every anchor made the fact-check
    validator quadratic in the bundle size. The index lives only as long as
    one run: scripts that write case files share ``case_evidence_path`` and
    must never see a stale answer.
    """

    owned: frozenset[Path]  # artifacts (ACQUIRED_PATH_KEYS) and text derivatives
    flagged: frozenset[Path]  # text derivatives flagged for human verification


def item_paths(case_dir: Path, item: dict[str, Any]) -> ItemPaths:
    """Resolve one item's artifact and text-derivative paths."""
    owned = {path for key in ACQUIRED_PATH_KEYS if (path := case_evidence_path(case_dir, item.get(key))) is not None}
    flagged: set[Path] = set()
    derivatives = item.get("text_derivatives")
    for derivative in derivatives if isinstance(derivatives, list) else []:
        if not isinstance(derivative, dict):
            continue
        path = case_evidence_path(case_dir, derivative.get("path"))
        if path is not None:
            owned.add(path)
            if derivative.get("human_verification_required") is True:
                flagged.add(path)
    return ItemPaths(frozenset(owned), frozenset(flagged))


class BundlePathIndex(dict[str, ItemPaths]):
    """``item_paths`` per bundle item, keyed as ``bundles`` is.

    An item is resolved when first looked up and kept for the run. Resolving
    lazily keeps the validator's behaviour where it never looks at an item's
    files: a malformed path that ``case_evidence_path`` cannot resolve fails
    only where it failed before.
    """

    def __init__(self, case_dir: Path, bundles: Mapping[str, dict[str, Any]]) -> None:
        super().__init__()
        self._case_dir = case_dir
        self._bundles = bundles

    def __missing__(self, evidence_id: str) -> ItemPaths:
        paths = self[evidence_id] = item_paths(self._case_dir, self._bundles[evidence_id])
        return paths


def bundle_path_index(case_dir: Path, bundles: Mapping[str, dict[str, Any]]) -> BundlePathIndex:
    """A per-run ``BundlePathIndex`` of ``bundles``."""
    return BundlePathIndex(case_dir, bundles)


def item_lists(case_dir: Path, item: dict[str, Any], relative: str,
               owned: frozenset[Path] | None = None) -> bool:
    """Whether an evidence-bundle item lists the case file ``relative``.

    ``owned`` is the item's ``ItemPaths.owned`` when the caller indexed the
    bundle; without it the item's paths are resolved here.
    """
    target = case_evidence_path(case_dir, relative)
    if target is None:
        return False
    if owned is not None:
        return target in owned
    listed = [item.get(key) for key in ACQUIRED_PATH_KEYS]
    derivatives = item.get("text_derivatives")
    listed += [d.get("path") for d in derivatives if isinstance(d, dict)] if isinstance(derivatives, list) else []
    return any(case_evidence_path(case_dir, value) == target for value in listed if isinstance(value, str))


def fact_checker_acquired(case_dir: Path, entry: dict[str, Any], bundles: dict[str, dict[str, Any]],
                          registry: dict[str, Any] | None,
                          index: Mapping[str, ItemPaths] | None = None) -> bool:
    """Whether an evidence_for entry quotes from a file the fact-checker
    acquired, and any evidence item it cites lists that same file.

    In the Pi harness the registry receipt decides. Without it (another
    runtime, an offline check) the best record is an item the fact-checker
    created that lists the file."""
    ref = entry.get("source_ref") if isinstance(entry.get("source_ref"), dict) else {}
    paths = [p for p in (ref.get("path"), entry.get("local_file")) if isinstance(p, str) and p.strip()]
    cites = entry.get("evidence_bundle_id") is not None
    cited_id = normalized(entry.get("evidence_bundle_id"))
    cited = bundles.get(cited_id) if cites else None

    # ``index`` (bundle_path_index, same keys as ``bundles``) saves resolving
    # every item's paths again for each entry.
    def owned(evidence_id: str) -> frozenset[Path] | None:
        return index[evidence_id].owned if index is not None else None

    for path in paths:
        if registry is not None:
            acquired = fact_checker_capture(case_dir, path, registry)
        else:
            acquired = any(item.get("created_by") == "fact-checker" and item_lists(case_dir, item, path, owned(evidence_id))
                           for evidence_id, item in bundles.items())
        if acquired and (not cites or (cited is not None and item_lists(case_dir, cited, path, owned(cited_id)))):
            return True
    return False
