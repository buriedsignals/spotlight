"""Portable resolver and durable transitions for one Spotlight case."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Callable

from .contract import OrchestrationError
from .dependencies import material_only_case
from .resolver import normalized_resolution
from .storage import load_state, resolve_case, transaction
from . import review, transitions

__all__ = [
    "OrchestrationError",
    "approve",
    "continue_without_research",
    "resume_stopped_research",
    "repair_claim_links",
    "decide_ingest",
    "decide_report",
    "issue_review_nonce",
    "record_amendment",
    "record_attempt",
    "reset_corrections",
    "request_follow_up",
    "resolve",
    "review_edit",
    "review_passages",
    "review_view",
    "seal_investigation_gate",
    "start_research_round",
    "write_report_skeleton",
    "report_quotes",
]


def resolve(
    case_dir: str | Path, *, authorized_cases_root: str | Path | None = None
) -> dict[str, Any]:
    """Resolve current durable state without writing case files or locks."""
    case = resolve_case(case_dir, authorized_cases_root)
    return normalized_resolution(case, load_state(case))


def _transition(
    case_dir: str | Path,
    operation: Callable[..., None],
    *args: Any,
    authorized_cases_root: str | Path | None = None,
) -> Any:
    case = resolve_case(case_dir, authorized_cases_root)
    with transaction(case) as data_descriptor:
        return operation(case, data_descriptor, *args)


def approve(
    case_dir: str | Path,
    gate: str,
    approved_by: str,
    approved_at: str,
    *,
    nonce: str | None = None,
    digest: str | None = None,
    authorized_cases_root: str | Path | None = None,
) -> None:
    """Record a human approval. ``nonce``/``digest`` come from the review page;
    without them the approval is recorded on the command-line channel."""
    _transition(
        case_dir,
        transitions.approve,
        gate,
        approved_by,
        approved_at,
        nonce,
        digest,
        authorized_cases_root=authorized_cases_root,
    )


def reset_corrections(case_dir: str | Path, *, authorized_cases_root: str | Path | None = None) -> None:
    _transition(case_dir, transitions.reset_corrections, authorized_cases_root=authorized_cases_root)


def record_attempt(
    case_dir: str | Path,
    kind: str,
    gap: str,
    reopen: bool = True,
    *,
    authorized_cases_root: str | Path | None = None,
) -> None:
    _transition(
        case_dir,
        transitions.record_attempt,
        kind,
        gap,
        reopen,
        authorized_cases_root=authorized_cases_root,
    )


def start_research_round(
    case_dir: str | Path, *, authorized_cases_root: str | Path | None = None
) -> None:
    """Append a stalled investigation's proposed round (data/research-round.json)
    to the research plan after D1; the Research page approves it with its leads."""
    _transition(
        case_dir, transitions.start_research_round, authorized_cases_root=authorized_cases_root
    )


def continue_without_research(
    case_dir: str | Path, *, authorized_cases_root: str | Path | None = None
) -> None:
    """While Research is off, drop the research plan at the member's request;
    the Methodology gate reopens for the plan without research."""
    _transition(
        case_dir, transitions.continue_without_research, authorized_cases_root=authorized_cases_root
    )


def resume_stopped_research(
    case_dir: str | Path, *, authorized_cases_root: str | Path | None = None
) -> None:
    """The way out of a stop at Research (transitions.resume_stopped_research)."""
    _transition(
        case_dir, transitions.resume_stopped_research, authorized_cases_root=authorized_cases_root
    )


def repair_claim_links(
    case_dir: str | Path, *, authorized_cases_root: str | Path | None = None
) -> None:
    """Write the claim links findings already name (transitions.repair_claim_links)."""
    _transition(
        case_dir, transitions.repair_claim_links, authorized_cases_root=authorized_cases_root
    )


def record_amendment(
    case_dir: str | Path, *, build: bool = False, authorized_cases_root: str | Path | None = None
) -> None:
    """Check AMENDMENT mode's data/methodology-amendment.json against the
    member's Research marks (D8); apply and bind it, or send it back."""
    _transition(
        case_dir, transitions.record_amendment, build, authorized_cases_root=authorized_cases_root
    )


def request_follow_up(
    case_dir: str | Path,
    instructions: str,
    *,
    nonce: str | None = None,
    digest: str | None = None,
    decided_by: str | None = None,
    decided_at: str | None = None,
    requested_by_role: str | None = None,
    shown_gate: str | None = None,
    shown_digest: str | None = None,
    authorized_cases_root: str | Path | None = None,
) -> None:
    """Send the case back to Investigation. ``nonce``/``digest`` come from the
    Investigation gate page, which also names the member. Without them the
    request is the agent's: ``requested_by_role`` (default ``orchestrator``),
    set by the harness, is recorded instead of a name."""
    _transition(
        case_dir,
        transitions.request_follow_up,
        instructions,
        nonce,
        digest,
        decided_by,
        decided_at,
        requested_by_role,
        shown_gate,
        shown_digest,
        authorized_cases_root=authorized_cases_root,
    )


def seal_investigation_gate(
    case_dir: str | Path, *, authorized_cases_root: str | Path | None = None
) -> None:
    _transition(
        case_dir,
        transitions.seal_investigation_gate,
        authorized_cases_root=authorized_cases_root,
    )


def write_report_skeleton(
    case_dir: str | Path, *, authorized_cases_root: str | Path | None = None
) -> bool:
    """At Report, write data/report-draft.json's structure with empty prose
    when no draft exists yet; returns whether it wrote one."""
    return _transition(
        case_dir,
        transitions.write_report_skeleton,
        authorized_cases_root=authorized_cases_root,
    )


def report_quotes(
    case_dir: str | Path, *, authorized_cases_root: str | Path | None = None
) -> dict[str, list[dict[str, str]]]:
    """Read-only: the passages a report draft may quote, per finding."""
    return review.report_quotes(resolve_case(case_dir, authorized_cases_root))


def decide_report(
    case_dir: str | Path,
    decision: str,
    *,
    nonce: str | None = None,
    digest: str | None = None,
    decided_by: str | None = None,
    decided_at: str | None = None,
    authorized_cases_root: str | Path | None = None,
) -> None:
    _transition(
        case_dir,
        transitions.decide_report,
        decision,
        nonce,
        digest,
        decided_by,
        decided_at,
        authorized_cases_root=authorized_cases_root,
    )


def decide_ingest(
    case_dir: str | Path,
    decision: str,
    *,
    nonce: str | None = None,
    digest: str | None = None,
    decided_by: str | None = None,
    decided_at: str | None = None,
    authorized_cases_root: str | Path | None = None,
) -> None:
    _transition(
        case_dir,
        transitions.decide_ingest,
        decision,
        nonce,
        digest,
        decided_by,
        decided_at,
        authorized_cases_root=authorized_cases_root,
    )


def issue_review_nonce(
    case_dir: str | Path, gate: str, *, authorized_cases_root: str | Path | None = None
) -> str:
    """Record a one-time page nonce for ``gate``; only its hash is stored."""
    return _transition(
        case_dir, review.issue_nonce, gate, authorized_cases_root=authorized_cases_root
    )


def review_edit(
    case_dir: str | Path,
    gate: str,
    edit: object,
    *,
    authorized_cases_root: str | Path | None = None,
) -> None:
    """Apply one page edit and save ``data/<gate>-review.json`` under the case lock.

    An ingest edit then rebuilds the knowledge batch, after the lock is
    released (the builder takes it itself), so the page's next view shows the
    batch and digest the edit produced."""
    _transition(
        case_dir, review.apply_edit, gate, edit, authorized_cases_root=authorized_cases_root
    )
    if gate == "ingest":
        review.rebuild_ingest_batch(resolve_case(case_dir, authorized_cases_root))


def review_passages(
    case_dir: str | Path, gate: str, *, authorized_cases_root: str | Path | None = None
) -> dict[str, Any]:
    """Read-only case-search passages for the claims ``gate``'s page shows."""
    return review.case_passages(resolve_case(case_dir, authorized_cases_root), gate)


def review_view(
    case_dir: str | Path, gate: str, *, authorized_cases_root: str | Path | None = None
) -> dict[str, Any]:
    """Read-only page model for ``gate`` with the resolver's pending gate and receipt."""
    review.require_gate(gate)
    case = resolve_case(case_dir, authorized_cases_root)
    state = load_state(case)
    status = normalized_resolution(case, state)
    pending = review.pending_gate(status)
    view = review.build_view(case, gate)
    stored = (
        state["approvals"].get(gate)
        if gate in {"methodology", "research", "investigation_gate"}
        else state["decisions"].get(gate)
    )
    if gate == "investigation_gate" and stored is None:
        # The gate's other outcome: the member sent the case back to Investigation.
        stored = state.get("follow_up")
    receipt = None
    if pending != gate and review.decision_backed(
        case, gate, stored, review.effective_ledger(case, state), bind_review=False
    ):
        # Approvals record approved_by; the other decisions decided_by.
        # Receipts written before names were recorded show no name. A
        # follow-up the agent requested records its role, never a name.
        receipt = {
            "decision": stored.get("decision", "approved"),
            "approved_by": stored.get("approved_by", stored.get("decided_by")),
            "approved_at": stored.get("approved_at", stored.get("decided_at")),
            "requested_by_role": stored.get("requested_by_role"),
            **{k: stored["review"][k] for k in ("channel", "review_digest", "nonce_sha256")},
        }
    elif (
        pending != gate
        and isinstance(stored, dict)
        and stored is state.get("follow_up")
        and "review" not in stored
    ):
        # A follow-up recorded before follow-ups said who asked: shown as
        # legacy, with no name, since nothing backs one.
        receipt = {
            "decision": "follow_up",
            "approved_by": None,
            "approved_at": None,
            "requested_by_role": None,
            "channel": "legacy",
            "review_digest": None,
            "nonce_sha256": None,
        }
    stopped = gate == "investigation_gate" and review.investigation_stop(status)
    if stopped:  # a stopped case cannot be approved, so sending it back is the one decision left
        # spotlight-stall 2026-11-25: the stop's failures were shown as the case's
        # blocking failures, so a member who fixed the files still saw them after
        # a reload. They are the record of the stop, shown as such with its time;
        # "blocking" stays the case's check as it is now.
        gaps = status["blocked"].get("gaps_report") or [status["blocked"].get("gap") or ""]
        lines = [line.strip() for gap in gaps for line in str(gap).splitlines() if line.strip()]
        view = {**view, "stop_report": {"recorded_at": status["blocked"].get("recorded_at"), "lines": lines}}
    warning = review.local_model_warning() if gate == "investigation_gate" else None
    can_reopen = (
        (gate in {"investigation_gate", "report"}
         and status["phase"] in {"investigation_gate_approval", "investigation_gate_finalization", "report"})
        or (gate in {"investigation_gate", "ingest"}
            and pending == "ingest"
            and not material_only_case(case))
    )
    return {**view, **({"model_warning": warning} if warning else {}), "phase": status["phase"], "pending_gate": pending, "receipt": receipt,
            "can_request_follow_up": stopped or can_reopen}
