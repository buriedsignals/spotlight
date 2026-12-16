"""Optional command-line adapter for the Spotlight orchestration module."""

from __future__ import annotations

import argparse
from pathlib import Path
import json
import sys

from . import (
    OrchestrationError,
    approve,
    continue_without_research,
    resume_stopped_research,
    repair_claim_links,
    decide_ingest,
    decide_report,
    issue_review_nonce,
    record_amendment,
    record_attempt,
    reset_corrections,
    request_follow_up,
    resolve,
    review_edit,
    review_passages,
    review_view,
    seal_investigation_gate,
    start_research_round,
    write_report_skeleton,
    report_quotes,
)
from .contract import RECORDABLE_ATTEMPTS
from . import review
from .dependencies import material_only_case
from .resolver import load_ingestion_marker
from .review import REVIEW_GATES, ReviewDigestChanged

# Exit code the review server reads as "the record changed; reload the page".
DIGEST_CHANGED_EXIT = 4


def add_review_receipt(parser: argparse.ArgumentParser) -> None:
    # The review server passes the page's nonce and digest; without them the
    # decision is recorded on the command-line channel.
    parser.add_argument("--nonce", help=argparse.SUPPRESS)
    parser.add_argument("--digest", help=argparse.SUPPRESS)


def add_decider(parser: argparse.ArgumentParser) -> None:
    # The member who decided; the review server passes the page's name.
    parser.add_argument("--decided-by")
    parser.add_argument("--decided-at")


def add_case_boundary(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--authorized-cases-root", help=argparse.SUPPRESS)
    parser.add_argument("case_dir")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    status = commands.add_parser("status")
    status.add_argument("--json", action="store_true")
    add_case_boundary(status)
    approval = commands.add_parser("approve")
    approval.add_argument("gate", choices=("methodology", "research", "investigation_gate"))
    approval.add_argument("--approved-by", required=True)
    approval.add_argument("--approved-at", required=True)
    add_review_receipt(approval)
    add_case_boundary(approval)
    attempt = commands.add_parser("record-attempt")
    attempt.add_argument("kind", choices=RECORDABLE_ATTEMPTS)
    attempt.add_argument("--gap", required=True)
    # Code's count of a failed correction: the resolver keeps reporting the real failures.
    attempt.add_argument("--no-reopen", dest="reopen", action="store_false")
    add_case_boundary(attempt)
    add_case_boundary(commands.add_parser("reset-corrections"))
    add_case_boundary(commands.add_parser("resume-research"))
    add_case_boundary(commands.add_parser("repair-claim-links"))
    research_round = commands.add_parser("start-research-round")
    add_case_boundary(research_round)
    amendment = commands.add_parser("record-amendment")
    amendment.add_argument("--build", action="store_true")
    add_case_boundary(amendment)
    without_research = commands.add_parser("continue-without-research")
    add_case_boundary(without_research)
    follow_up = commands.add_parser("request-follow-up")
    follow_up.add_argument("--instructions", required=True)
    add_review_receipt(follow_up)
    add_decider(follow_up)
    # Without a page nonce the follow-up is the agent's; the harness names
    # the requesting role (default orchestrator), never a member.
    follow_up.add_argument("--requested-by-role")
    follow_up.add_argument("--shown-gate", choices=("report", "ingest"))
    follow_up.add_argument("--shown-digest")
    add_case_boundary(follow_up)
    seal = commands.add_parser("seal-investigation-gate")
    add_case_boundary(seal)
    report = commands.add_parser("decide-report")
    report.add_argument("decision", choices=("completed", "declined"))
    add_review_receipt(report)
    add_decider(report)
    add_case_boundary(report)
    ingest = commands.add_parser("decide-ingest")
    ingest.add_argument("decision", choices=("requested", "completed", "declined"))
    add_review_receipt(ingest)
    add_decider(ingest)
    add_case_boundary(ingest)
    nonce = commands.add_parser("issue-review-nonce")
    nonce.add_argument("gate", choices=REVIEW_GATES)
    add_case_boundary(nonce)
    view = commands.add_parser("review-view")
    view.add_argument("gate", choices=REVIEW_GATES)
    add_case_boundary(view)
    passages = commands.add_parser("review-passages")
    passages.add_argument("gate", choices=REVIEW_GATES)
    add_case_boundary(passages)
    skeleton = commands.add_parser("report-skeleton")
    add_case_boundary(skeleton)
    edit = commands.add_parser("review-edit")
    edit.add_argument("gate", choices=REVIEW_GATES)
    edit.add_argument("--edit", required=True, help="one edit as a JSON object")
    add_case_boundary(edit)
    return parser


# The newsroom edition's Ingest steps reach the agent here, with the resolved
# state, and only on a newsroom-mode install: the skills stay the solo steps,
# and a solo install's status carries nothing more.
NEWSROOM_INGEST = (
    "Newsroom edition. This replaces what the ingest skill says about newsroom mode. "
    "Draft and review the batch as an activated solo case does: the analyst's proposal, the built batch, the ingest page. "
    "Nothing is written to a member wiki. Once the member has requested ingestion (resume_at \"ingest\"), "
    "submit the approved batch by code: the newsroom_submit tool in the Pi harness, "
    "or in any other runtime `NODE_USE_ENV_PROXY=1 node harness/pi/src/newsroom-submit.ts {CASE_DIR}`. "
    "Never type the batch into a tool call yourself. If the newsroom refuses the batch, "
    "give the member its reasons and stop; the case stays at Ingest. Then resolve again. "
    "Running the command in any other runtime: run it in the background and watch its output, "
    "because the command may wait for the member and a foreground command shows nothing until it exits. "
    "Allow it up to 20 minutes. If a line starting with `SPOTLIGHT_SIGN_IN_URL: ` appears, "
    "give the member the address on that line exactly as printed and say that a browser sign-in "
    "to the newsroom is needed; the command goes on by itself once they have signed in. "
    "The line after it says whether a browser was opened: if one was, the member needs the address "
    "only if no sign-in page appeared. "
    "If you cannot run commands in the background and no browser opens, ask the member to run the "
    "same command in their own terminal. Exit 0: submitted; if the outcome has a `notice`, give it "
    "to the member. An outcome `already_submitted` means an earlier run submitted the batch and nothing was sent; resolve the case again. Exit 3: the batch was not accepted: the newsroom refused it, or an evidence file it cites "
    "must be fixed first; give the member the reasons, which name each file, "
    "and stop; the case stays at Ingest. Exit 4: the sign-in did not happen; "
    "give the member the message and stop. Exit 5: the newsroom's service could not be used; "
    "give the member the message, which says what to change (in a sandboxed shell, the newsroom's "
    "host must be allowed on the network), and stop. Exit 2: a setting is missing or wrong; "
    "give the member the message and stop."
)


# A newsroom case whose batch was submitted (its ingest completed with
# destination "newsroom"). The resolver reports it `complete` because
# Spotlight's own steps have ended, but the newsroom's Case Review has only
# begun: this note says so, and names the two steps that follow.
NEWSROOM_SUBMITTED = (
    "Newsroom edition. This case's batch was submitted for the newsroom's Case Review. "
    "The case is not finished: `complete` means only that Spotlight's own steps have ended. Do not tell the member "
    "the case is done; unless the journalist says the review has moved on, tell them the batch is in Case Review. "
    "Next, the journalist reviews the batch on the "
    "newsroom's review page and approves it there. Spotlight cannot see how far the review has got, so ask the "
    "journalist rather than assume. When the journalist says the reviewer handed decision flags back, follow "
    "`newsroom_case_review`. Once the journalist has approved the batch and asks for a publication review, "
    "follow `newsroom_release`."
)


# The publication review step, after Case Review. Spotlight cannot know
# when the newsroom admitted the batch, so the note is conditional.
NEWSROOM_RELEASE = (
    "Newsroom edition. The step after the newsroom's Case Review. When the journalist has approved "
    "the batch in the newsroom and asks for a publication review, run "
    "`NODE_USE_ENV_PROXY=1 node harness/pi/src/newsroom-release.ts {CASE_DIR} --list` and go through the "
    "listed claims, events and story arcs with the journalist. Each release is a complete snapshot: once an "
    "editor approves it, it replaces the case's public context, and records left out of it stop being public. "
    "Records marked in_last_approved are in the latest approved release, so they are public now (perhaps at an "
    "older version) or will be once the case is published; tell the journalist which of them the choice would drop. "
    "Then stage what the journalist chose: the same command with `--select ID...` (IDs exactly as --list "
    "printed them) or with `--all`. Never edit or invent an ID. The command opens the review page; an editor "
    "approves or rejects the release there, not you. "
    "Run the command in the background and watch its output, because it may wait for the member and a "
    "foreground command shows nothing until it exits. Allow it up to 20 minutes. If a line starting with "
    "`SPOTLIGHT_SIGN_IN_URL: ` appears, give the member the address on that line exactly as printed and say "
    "that a browser sign-in to the newsroom is needed; the command goes on by itself once they have signed in. "
    "The line after it says whether a browser was opened: if one was, the member needs the address only if no "
    "sign-in page appeared. If you cannot run commands in the background and no browser opens, ask the member "
    "to run the same command in their own terminal. "
    "Exit 0: listed, or the release is pending review; give the member any `notice`, `warnings`, `superseded`, "
    "`left_out` records and `dropped_events`. Exit 3: nothing was staged, or another release is pending; give "
    "the member the reasons and any `notice`, and stop. Exit 4: the sign-in did not happen; give the member the "
    "message and stop. Exit 5: the newsroom's service could not be used; give the member the message, which "
    "says what to change (in a sandboxed shell, the newsroom's host must be allowed on the network), and stop. "
    "Exit 2: a setting or an argument is wrong, or the case cannot record a release; give the member the "
    "message and stop."
)


# The same case, before the journalist approves the batch: the newsroom's
# reviewer may hand decision flags back to the agent during Case Review.
# Spotlight cannot know when, so the note is conditional too.
NEWSROOM_CASE_REVIEW = (
    "Newsroom edition. The step during the newsroom's Case Review. When the journalist says the reviewer "
    "handed decision flags back (saved Amend or Investigate further on the review page), run "
    "`NODE_USE_ENV_PROXY=1 node harness/pi/src/newsroom-resolve.ts {CASE_DIR} --list`. It lists the flags handed "
    "over, each with its code, reason and excerpts, the reviewer's note, the claim, the claim's `assessments` "
    "(each with its `assessment_id`), its `basis_candidates` and the actions it allows. If it gives a `notice`, "
    "give it to the member first. Go through them with the "
    "journalist one flag at a time. Amend allows only accept_with_amendments, which either revises one of the "
    "claim's assessments (verdict, confidence, rationale or verification methods) or adds a new assessment of "
    "the claim. A verified, disputed or false verdict needs verification methods and a basis: a revision cannot "
    "add a basis, so for an assessment with none, add a new one resting on `basis_candidates`. "
    "Investigate further allows exclude (the claim leaves the batch), accept_with_reason, or accept_with_amendments. "
    "A flag listed with no actions cannot be resolved here; the journalist decides it on the review page. "
    "Every decision needs a reason: draft it and have the journalist confirm it; the newsroom shows the agent as "
    "its author. You may research a flag further when it helps the decision and `web_research` is true; keep it "
    "light, use it only for the decision and its reason, and attach no evidence: a revision keeps the assessment's "
    "basis, and a new assessment rests only on records already in the batch. Research here writes nothing into the case folder: no fetched page, note or log entry, because a "
    "changed case file, such as data/investigation-log.json, undoes the case's submitted state. When "
    "`web_research` is false (a sensitive or protected case), do no web research; use only what the case "
    "already holds. "
    "Never edit data/fact-check.json or any other case file for these decisions: the newsroom keeps the amended "
    "assessments, and the case keeps only a receipt. Then send every decision at once: the same command with "
    "`--send --revision N` (N exactly as --list printed review_revision) and, on stdin, "
    "{\"decisions\": [{\"flag_id\": ..., \"action\": ..., \"reason\": ...}]}, with flag IDs exactly as "
    "--list printed them. Only with accept_with_amendments, a decision either revises, with \"assessment\": {only "
    "the fields that change} and, when the claim has several, \"assessment_id\", or adds, with "
    "\"add_assessment\": {\"verdict\", \"confidence\", \"rationale\", \"verification_methods\", \"basis_ids\": "
    "[basis_id values from that flag's basis_candidates]}. Flags on the same claim that should share one new "
    "assessment give the same \"add_key\" and the same add_assessment. When a decision adds, put your model's ID "
    "in a top-level \"model\". Never edit or invent an ID. The command opens the review page; the journalist "
    "approves the batch there, not you. "
    "Run the command in the background and watch its output, because it may wait for the member and a "
    "foreground command shows nothing until it exits. Allow it up to 20 minutes. If a line starting with "
    "`SPOTLIGHT_SIGN_IN_URL: ` appears, give the member the address on that line exactly as printed and say "
    "that a browser sign-in to the newsroom is needed; the command goes on by itself once they have signed in. "
    "The line after it says whether a browser was opened: if one was, the member needs the address only if no "
    "sign-in page appeared. If you cannot run commands in the background and no browser opens, ask the member "
    "to run the same command in their own terminal. "
    "Exit 0: listed, or the decisions were applied (state `resolved`); never send them again, even when a "
    "`notice` says the receipt was not recorded or the page did not open. Give the member any `notice` and the "
    "flags `readiness` still lists as unresolved. Exit 3: nothing was applied. `stale`: the review changed; "
    "`not_applied`: the answer was lost and the decisions did not show as applied when checked. For both, list "
    "again and go through what is still handed over before deciding again. `refused`: give the "
    "member the newsroom's errors as written and stop. `not_submitted`: the case's batch was never submitted, "
    "or the case changed since; give the member the reasons and stop. Exit 4: the sign-in did not happen; give the member the "
    "message and stop. Exit 5: the newsroom's service could not be used; give the member the message, which "
    "says what to change (in a sandboxed shell, the newsroom's host must be allowed on the network), and stop. "
    "Exit 2: a setting, an argument or a decision is wrong, or the case cannot record the resolution; nothing "
    "was sent. Fix a decision with the journalist and send again; otherwise give the member the message and stop."
)


def _submitted_to_newsroom(status: dict[str, object], case_dir: str) -> bool:
    ingest = status.get("ingest")
    if status.get("next_phase") != "complete" or not isinstance(ingest, dict) or ingest.get("state") != "completed":
        return False
    try:
        return load_ingestion_marker(Path(case_dir).resolve()).get("destination") == "newsroom"
    except OrchestrationError:
        return False


def _with_newsroom_note(status: dict[str, object], case_dir: str) -> dict[str, object]:
    if status.get("next_phase") == "ingest":
        # A case that holds only material has no analyst step and, in the
        # newsroom edition, nothing to submit: the note would mislead.
        if material_only_case(Path(case_dir).resolve()):
            return status
        notes = {"newsroom_edition": NEWSROOM_INGEST}
    elif _submitted_to_newsroom(status, case_dir):
        notes = {"newsroom_submitted": NEWSROOM_SUBMITTED, "newsroom_case_review": NEWSROOM_CASE_REVIEW,
                 "newsroom_release": NEWSROOM_RELEASE}
    else:
        return status
    try:
        newsroom = review.ingest_mode() == "newsroom"
    except OrchestrationError:
        return status
    return {**status, **notes} if newsroom else status


def dispatch(args: argparse.Namespace) -> dict[str, object] | None:
    boundary = {"authorized_cases_root": args.authorized_cases_root}
    if args.command == "status":
        return _with_newsroom_note(resolve(args.case_dir, **boundary), args.case_dir)
    if args.command == "review-view":
        return review_view(args.case_dir, args.gate, **boundary)
    if args.command == "review-passages":
        return review_passages(args.case_dir, args.gate, **boundary)
    if args.command == "issue-review-nonce":
        return {"nonce": issue_review_nonce(args.case_dir, args.gate, **boundary)}
    if args.command == "report-skeleton":
        return {"written": write_report_skeleton(args.case_dir, **boundary), "quotes": report_quotes(args.case_dir, **boundary)}
    if args.command == "review-edit":
        try:
            edit = json.loads(args.edit)
        except json.JSONDecodeError as exc:
            raise OrchestrationError(f"--edit must be JSON: {exc}") from exc
        review_edit(args.case_dir, args.gate, edit, **boundary)
        return review_view(args.case_dir, args.gate, **boundary)
    receipt = {
        "nonce": getattr(args, "nonce", None),
        "digest": getattr(args, "digest", None),
    }
    decider = {
        "decided_by": getattr(args, "decided_by", None),
        "decided_at": getattr(args, "decided_at", None),
    }
    if args.command == "approve":
        approve(
            args.case_dir,
            args.gate,
            args.approved_by,
            args.approved_at,
            **receipt,
            **boundary,
        )
    elif args.command == "record-attempt":
        record_attempt(args.case_dir, args.kind, args.gap, args.reopen, **boundary)
    elif args.command == "reset-corrections":
        reset_corrections(args.case_dir, **boundary)
    elif args.command == "start-research-round":
        start_research_round(args.case_dir, **boundary)
    elif args.command == "record-amendment":
        record_amendment(args.case_dir, build=args.build, **boundary)
    elif args.command == "repair-claim-links":
        repair_claim_links(args.case_dir, **boundary)
    elif args.command == "resume-research":
        resume_stopped_research(args.case_dir, **boundary)
    elif args.command == "continue-without-research":
        continue_without_research(args.case_dir, **boundary)
    elif args.command == "request-follow-up":
        request_follow_up(
            args.case_dir,
            args.instructions,
            **receipt,
            **decider,
            requested_by_role=args.requested_by_role,
            shown_gate=args.shown_gate,
            shown_digest=args.shown_digest,
            **boundary,
        )
    elif args.command == "seal-investigation-gate":
        seal_investigation_gate(args.case_dir, **boundary)
    elif args.command == "decide-report":
        decide_report(args.case_dir, args.decision, **receipt, **decider, **boundary)
    else:
        decide_ingest(args.case_dir, args.decision, **receipt, **decider, **boundary)
    return None


def main() -> int:
    args = build_parser().parse_args()
    try:
        value = dispatch(args)
        if value is not None and args.command != "status":
            print(json.dumps(value, sort_keys=True))
        elif value is not None:
            print(
                json.dumps(value, sort_keys=True)
                if args.json
                else f"{value['status']}: {value['phase']}"
            )
    except ReviewDigestChanged as exc:
        print(f"FAIL  {exc}", file=sys.stderr)
        return DIGEST_CHANGED_EXIT
    except OrchestrationError as exc:
        print(f"FAIL  {exc}", file=sys.stderr)
        return 3
    return 0
