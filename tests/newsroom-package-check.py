#!/usr/bin/env python3
"""Newsroom Submit (scripts/newsroom-package.py, scripts/newsroom_batch.py)
and the ingest page's view of it.

The approved batch is prepared as the newsroom service's input; a submission
is recorded only after the member requested ingestion, under a recorded
intent; the ingest page shows a refused submission's reasons. Offline cases
from tests/fixtures/review_case.py.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import subprocess
import sys
import unittest
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

PACKAGE = ROOT / "scripts" / "newsroom-package.py"
_SPEC = importlib.util.spec_from_file_location("review_gate_check", ROOT / "tests" / "review-gate-check.py")
GATES = importlib.util.module_from_spec(_SPEC)
assert _SPEC.loader is not None
_SPEC.loader.exec_module(GATES)


class NewsroomPackage(GATES.CaseFixture):
    def setUp(self) -> None:
        super().setUp()
        self.config = self.root / "spotlight-config.json"
        self.config.write_text(json.dumps({"knowledge_destination": {"mode": "newsroom"}}), encoding="utf-8")
        self.env = {**os.environ, "SPOTLIGHT_CONFIG": str(self.config)}

    def run_seam(self, *args: str, expect: int = 0, script: Path = PACKAGE) -> subprocess.CompletedProcess[str]:
        result = subprocess.run([sys.executable, str(script), *args], capture_output=True, text=True, env=self.env)
        self.assertEqual(result.returncode, expect, result.stderr or result.stdout)
        return result

    def request(self, case: Path, expect: int = 0) -> subprocess.CompletedProcess[str]:
        return self.run_seam("request", str(case), "--case-id", "case-uuid", "--batch-id", "batch-uuid",
                             "--out", str(self.root / "request.json"), expect=expect)

    def test_a_solo_install_prepares_nothing(self) -> None:
        case = self.build("solo", "ingest", "--clean", "--activated", "--proposal")
        self.config.write_text(json.dumps({"knowledge_destination": {"mode": "solo"}}), encoding="utf-8")
        self.assertIn("not in newsroom mode", self.request(case, expect=2).stderr)

    def run_with(self, *args: str, payload: dict, expect: int = 0) -> subprocess.CompletedProcess[str]:
        result = subprocess.run([sys.executable, str(PACKAGE), *args], input=json.dumps(payload),
                                capture_output=True, text=True, env=self.env)
        self.assertEqual(result.returncode, expect, result.stderr or result.stdout)
        return result

    def request_ingest(self, case: Path) -> None:
        seam = ROOT / "scripts" / "spotlight-orchestration.py"
        view = json.loads(self.run_seam("review-view", "ingest", str(case), script=seam).stdout)
        nonce = json.loads(self.run_seam("issue-review-nonce", "ingest", str(case), script=seam).stdout)["nonce"]
        self.run_seam("decide-ingest", "requested", "--nonce", nonce, "--digest", view["digest"], *GATES.DECIDER, str(case), script=seam)

    def test_a_submission_starts_only_after_the_member_requested_ingestion_and_is_recorded_under_its_intent(self) -> None:
        case = self.build("requested", "ingest", "--clean", "--activated", "--proposal")
        key, other, batch = "a" * 64, "b" * 64, "00000000-0000-4000-8000-0000000ba7c4"
        receipts = {"receipts": {f"submission-{batch}.json": {"tool": "start_case_review"}}, "review_state": "submitted"}
        begin = ("begin", str(case), "--package-sha256", key, "--batch-id", batch)
        complete = ("complete", str(case), "--package-sha256", key, "--batch-id", batch)
        # No member decision on the ingest page yet: nothing starts.
        self.assertIn("ingestion has not been requested", self.run_seam(*begin, expect=2).stderr)
        self.request_ingest(case)
        # No recorded intent: nothing is recorded as submitted.
        self.assertIn("no submission of this package is pending", self.run_with(*complete, payload=receipts, expect=2).stderr)
        self.assertFalse(json.loads(self.run_seam("pending", str(case)).stdout)["pending"])
        self.run_seam(*begin)
        # The intent keeps the batch id the service issued, so a restart sends that one again.
        self.assertEqual(json.loads(self.run_seam("pending", str(case)).stdout), {"pending": True, "idempotency_key": key, "batch_id": batch})
        # A resumed start with the same batch goes on; a different one waits.
        self.assertTrue(json.loads(self.run_seam(*begin).stdout)["resumed"])
        self.assertIn("different version of this case is pending",
                      self.run_seam("begin", str(case), "--package-sha256", other, "--batch-id", batch, expect=2).stderr)
        self.run_with(*complete, payload=receipts)
        marker = json.loads((case / "data" / "ingestion.json").read_text(encoding="utf-8"))
        self.assertEqual((marker["status"], marker["destination"], marker["batch_id"]), ("completed", "newsroom", batch))
        submission = json.loads((case / "data" / "newsroom-submission.json").read_text(encoding="utf-8"))
        self.assertEqual((submission["state"], submission["idempotency_key"]), ("submitted", key))
        self.assertEqual(json.loads((case / "receipts" / f"submission-{batch}.json").read_text(encoding="utf-8")), {"tool": "start_case_review"})
        seam = ROOT / "scripts" / "spotlight-orchestration.py"
        status = json.loads(self.run_seam("status", "--json", str(case), script=seam).stdout)
        self.assertEqual(status["ingest"], {"state": "completed", "resume_at": "seal"})
        # Recording the same outcome again changes nothing.
        self.assertTrue(json.loads(self.run_with(*complete, payload=receipts).stdout)["already_recorded"])
        # A rerun learns that the batch was submitted, and sends nothing.
        self.assertEqual(json.loads(self.run_seam("pending", str(case)).stdout), {"pending": False, "submitted": True, "batch_id": batch})

    def test_an_evidence_file_refused_before_any_intent_is_recorded_as_blocked_and_leaves_the_case_open(self) -> None:
        case = self.build("evidence", "ingest", "--clean", "--activated", "--proposal")
        key, batch = "a" * 64, "00000000-0000-4000-8000-0000000ba7c4"
        refused = ("blocked", str(case), "--package-sha256", key, "--before-begin")
        errors = {"errors": ["evidence file research/filing.txt: its content changed since the batch was approved"]}
        # Not before the member requested ingestion.
        self.assertIn("ingestion has not been requested", self.run_with(*refused, payload=errors, expect=2).stderr)
        self.request_ingest(case)
        # Without the flag a refusal still needs the intent.
        self.assertIn("no submission of this package is pending",
                      self.run_with("blocked", str(case), "--package-sha256", key, payload=errors, expect=2).stderr)
        self.run_with(*refused, payload=errors)
        submission = json.loads((case / "data" / "newsroom-submission.json").read_text(encoding="utf-8"))
        self.assertEqual((submission["state"], submission["integrity_failures"]),
                         ("blocked", [{"check": "evidence_file", "reason": errors["errors"][0]}]))
        self.assertFalse(json.loads(self.run_seam("pending", str(case)).stdout)["pending"])
        seam = ROOT / "scripts" / "spotlight-orchestration.py"
        self.assertEqual(json.loads(self.run_seam("status", "--json", str(case), script=seam).stdout)["ingest"],
                         {"state": "requested", "resume_at": "ingest"})
        ingest = json.loads(self.run_seam("review-view", "ingest", str(case), script=seam).stdout)
        self.assertEqual(ingest["content"]["submission"]["reasons"], errors["errors"])
        # A corrected submission starts as usual; while it is pending, no other refusal replaces it.
        self.run_seam("begin", str(case), "--package-sha256", key, "--batch-id", batch)
        self.assertIn("a submission is pending", self.run_with(*refused, payload=errors, expect=2).stderr)
        self.assertEqual(json.loads((case / "data" / "newsroom-submission.json").read_text(encoding="utf-8"))["state"], "pending")

    def test_only_a_newsroom_install_gets_the_newsroom_ingest_steps_with_its_status(self) -> None:
        case = self.build("note", "ingest", "--clean", "--activated")
        seam = ROOT / "scripts" / "spotlight-orchestration.py"
        status = json.loads(self.run_seam("status", "--json", str(case), script=seam).stdout)
        # The steps name the command a runtime without the harness submits with.
        note = status["newsroom_edition"]
        self.assertIn("`NODE_USE_ENV_PROXY=1 node harness/pi/src/newsroom-submit.ts {CASE_DIR}`", note)
        # A run without the launcher signs in itself: the agent runs it in the
        # background, passes the sign-in address on, and never handles a token.
        self.assertIn("in the background", note)
        self.assertIn("`SPOTLIGHT_SIGN_IN_URL: `", note)
        self.assertIn("`already_submitted`", note)
        for code in ("Exit 0:", "Exit 2:", "Exit 3:", "Exit 4:", "Exit 5:"):
            self.assertIn(code, note)
        self.assertNotIn("token", note.lower())
        solo = self.root / "solo-config.json"
        solo.write_text(json.dumps({"knowledge_destination": {"mode": "solo"}}), encoding="utf-8")
        plain = subprocess.run([sys.executable, str(seam), "status", "--json", str(case)], capture_output=True, text=True,
                               env={**os.environ, "SPOTLIGHT_CONFIG": str(solo)})
        self.assertEqual(plain.returncode, 0, plain.stderr)
        self.assertNotIn("newsroom_edition", json.loads(plain.stdout))

    def submitted(self, name: str) -> Path:
        """A case whose batch was submitted: its ingest completed with destination newsroom."""
        case = self.build(name, "ingest", "--clean", "--activated", "--proposal")
        key, batch = "a" * 64, "00000000-0000-4000-8000-0000000ba7c4"
        self.request_ingest(case)
        self.run_seam("begin", str(case), "--package-sha256", key, "--batch-id", batch)
        self.run_with("complete", str(case), "--package-sha256", key, "--batch-id", batch,
                      payload={"receipts": {f"submission-{batch}.json": {"tool": "start_case_review"}}, "review_state": "submitted"})
        return case

    def test_a_rerun_learns_the_batch_was_submitted_only_while_the_case_still_counts_its_ingest_completed(self) -> None:
        case = self.submitted("rerun")
        submitted = {"pending": False, "submitted": True, "batch_id": "00000000-0000-4000-8000-0000000ba7c4"}
        pending = lambda: json.loads(self.run_seam("pending", str(case)).stdout)
        self.assertEqual(pending(), submitted)
        self.run_seam("decide-ingest", "completed", str(case), script=ROOT / "scripts" / "spotlight-orchestration.py")
        self.assertEqual(pending(), submitted, "a sealed case too")
        path = case / "data" / "ingestion.json"
        marker = json.loads(path.read_text(encoding="utf-8"))
        for change in ({"package_sha256": "b" * 64}, {"destination": "solo"}, {"status": "requested"}):
            path.write_text(json.dumps({**marker, **change}), encoding="utf-8")
            self.assertEqual(pending(), {"pending": False}, change)
        path.write_text(json.dumps(marker), encoding="utf-8")
        self.assertEqual(pending(), submitted)
        # The approved case changed since: the resolver takes the ingest back, so a rerun is not told it is done.
        findings = case / "data" / "findings.json"
        findings.write_text(json.dumps({**json.loads(findings.read_text(encoding="utf-8")), "changed": True}), encoding="utf-8")
        self.assertEqual(pending(), {"pending": False})

    def test_a_release_receipt_is_written_once_for_a_registered_case_and_holds_only_what_it_may(self) -> None:
        case = self.build("release", "ingest", "--clean", "--activated")
        release_id = "00000000-0000-4000-8000-0000000e1ea5"
        receipt = {"release_id": release_id, "status": "pending", "digest": "c" * 64, "created_at": "2026-12-01T00:01:00Z",
                   "refs": [{"ref": {"id": {"type": "claim", "uuid": "aaaaaaaa-0000-4000-8000-000000000001"}, "version": 2}, "is_selected": True}],
                   "warnings": [], "received_at": "2026-12-01T00:01:01Z"}
        write = ("release", str(case), "--release-id", release_id)
        reference = {"case_ref": "00000000-0000-4000-8000-00000000c0de", "title": "Case", "editorial_origin": "https://newsroom.example",
                     "client_case_id": case.name}
        check = ("release-check", str(case))
        # Never registered, or registered but never confirmed: nothing to record, and the check says so first.
        self.assertIn("never registered", self.run_with(*write, payload=receipt, expect=2).stderr)
        self.assertIn("never registered", self.run_seam(*check, expect=2).stderr)
        self.run_with("register", str(case), payload={**reference, "confirmed": False})
        self.assertIn("never registered", self.run_with(*write, payload=receipt, expect=2).stderr)
        self.assertIn("never registered", self.run_seam(*check, expect=2).stderr)
        self.run_with("register", str(case), payload={**reference, "confirmed": True})
        # The check writes nothing, and refuses a receipts entry the receipt could not go into.
        before_check = sorted(path.relative_to(case) for path in case.rglob("*"))
        self.assertEqual(json.loads(self.run_seam(*check).stdout), {"ok": True})
        self.assertEqual(sorted(path.relative_to(case) for path in case.rglob("*")), before_check)
        (case / "receipts").write_text("", encoding="utf-8")
        self.assertIn("receipts in the case is not a folder", self.run_seam(*check, expect=2).stderr)
        (case / "receipts").unlink()
        if os.name == "posix" and os.geteuid() != 0:
            # A receipts folder that cannot be opened, or none and a case folder it cannot be made in.
            (case / "receipts").mkdir(mode=0o000)
            try:
                self.assertIn("receipts in the case cannot be opened", self.run_seam(*check, expect=2).stderr)
                (case / "receipts").chmod(0o500)
                self.assertIn("receipts in the case cannot be written", self.run_seam(*check, expect=2).stderr)
            finally:
                (case / "receipts").rmdir()
            mode = case.stat().st_mode & 0o777
            case.chmod(0o500)
            try:
                self.assertIn("cannot hold a receipts folder", self.run_seam(*check, expect=2).stderr)
            finally:
                case.chmod(mode)
        # The release document, people's emails or any other field are refused, and so is another release's receipt.
        for extra, reason in (({"document": {}}, "does not hold document"), ({"created_by": "j@newsroom.example"}, "does not hold created_by"),
                              ({"review_url": "https://newsroom.example/r"}, "does not hold review_url"),
                              ({"release_id": "00000000-0000-4000-8000-0000000e1ea6"}, "another release"),
                              ({"digest": "nope"}, "digest"), ({"refs": []}, "refs")):
            self.assertIn(reason, self.run_with(*write, payload={**receipt, **extra}, expect=2).stderr)
        self.assertIn("UUID4", self.run_with("release", str(case), "--release-id", "release-1", payload=receipt, expect=2).stderr)
        before = sorted(path.relative_to(case) for path in case.rglob("*"))
        self.assertEqual(json.loads(self.run_with(*write, payload=receipt).stdout),
                         {"ok": True, "already_recorded": False, "receipt": f"receipts/release-{release_id}.json"})
        path = case / "receipts" / f"release-{release_id}.json"
        self.assertEqual(json.loads(path.read_text(encoding="utf-8")), receipt)
        # Written once: a later run's receipt for the same release leaves it as it was.
        self.assertTrue(json.loads(self.run_with(*write, payload={**receipt, "status": "approved"}).stdout)["already_recorded"])
        self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["status"], "pending")
        # Only the receipt was added: no ingest marker, no submission state.
        self.assertEqual(sorted(path.relative_to(case) for path in case.rglob("*")),
                         sorted([*before, Path("receipts"), Path("receipts") / path.name]))
        self.assertEqual(json.loads(self.run_seam(*check).stdout), {"ok": True})
        self.config.write_text(json.dumps({"knowledge_destination": {"mode": "solo"}}), encoding="utf-8")
        self.assertIn("not in newsroom mode", self.run_with(*write, payload=receipt, expect=2).stderr)
        self.assertIn("not in newsroom mode", self.run_seam(*check, expect=2).stderr)

    def test_a_resolution_receipt_is_written_once_for_the_batch_the_case_submitted_and_holds_only_what_it_may(self) -> None:
        batch = "00000000-0000-4000-8000-0000000ba7c4"
        flag = "ffffffff-0000-4000-8000-000000000001"
        assessment = {"id": {"type": "assessment", "uuid": "aaaaaaaa-0000-4000-8000-000000000001"}, "version": 1}
        receipt = {"batch_id": batch, "expected_revision": 1, "review_revision": 2,
                   "resolution_by_flag_id": {flag: {"action": "accept_with_amendments", "reason": "Lowered", "amended_assessment_refs": [assessment]}},
                   "assessment_changes": [{"operation": "update", "assessment_ref": assessment, "confidence": "low"}],
                   "approval_readiness": {"unresolved_flag_ids": [], "is_ready": True}, "received_at": "2026-12-14T12:00:00Z"}
        reference = {"case_ref": "00000000-0000-4000-8000-00000000c0de", "title": "Case", "editorial_origin": "https://newsroom.example"}
        check = lambda case, expect=0: self.run_seam("resolution-check", str(case), expect=expect)
        write = lambda case, payload, *, batch_id=batch, revision="2", expect=0: self.run_with(
            "resolution", str(case), "--batch-id", batch_id, "--revision", revision, payload=payload, expect=expect)

        # Registered but never submitted: nothing to record, and the check says so first.
        unsent = self.build("unsent", "ingest", "--clean", "--activated", "--proposal")
        self.run_with("register", str(unsent), payload={**reference, "client_case_id": unsent.name, "confirmed": True})
        self.assertIn("never submitted to the newsroom", check(unsent, expect=2).stderr)
        self.assertIn("never submitted to the newsroom", write(unsent, receipt, expect=2).stderr)

        case = self.submitted("resolved")
        # Submitted, but never registered: refused, as for a release.
        self.assertIn("never registered", check(case, expect=2).stderr)
        self.assertIn("never registered", write(case, receipt, expect=2).stderr)
        self.run_with("register", str(case), payload={**reference, "client_case_id": case.name, "confirmed": True})
        # The check writes nothing and answers the batch the case submitted.
        before = {path.relative_to(case): path.read_bytes() for path in case.rglob("*") if path.is_file()}
        self.assertEqual(json.loads(check(case).stdout), {"ok": True, "batch_id": batch})
        self.assertEqual({path.relative_to(case): path.read_bytes() for path in case.rglob("*") if path.is_file()}, before)
        receipts = case / "receipts"
        if os.name == "posix" and os.geteuid() != 0:
            receipts.chmod(0o500)
            try:
                self.assertIn("receipts in the case cannot be written", check(case, expect=2).stderr)
            finally:
                receipts.chmod(0o700)

        # Only the allowed keys, for this batch and revision, with what was sent.
        other = "00000000-0000-4000-8000-0000000ba7c5"
        for payload, options, reason in (
                ({**receipt, "review_url": "https://newsroom.example/r?cap=x"}, {}, "does not hold review_url"),
                ({**receipt, "batch": {}}, {}, "does not hold batch"),
                ({**receipt, "batch_id": other}, {}, "another batch or revision"),
                (receipt, {"revision": "3"}, "another batch or revision"),
                ({**receipt, "batch_id": other}, {"batch_id": other}, "another batch than the case submitted"),
                (receipt, {"batch_id": "batch 1"}, "the service's id"),
                ({**receipt, "review_revision": 0}, {"revision": "0"}, "positive number"),
                ({**receipt, "resolution_by_flag_id": {}}, {}, "the resolutions sent"),
                ({**receipt, "assessment_changes": None}, {}, "the assessment changes sent")):
            self.assertIn(reason, write(case, payload, expect=2, **options).stderr, reason)
        self.assertFalse(list(receipts.glob("resolution-*")))

        self.assertEqual(json.loads(write(case, receipt).stdout),
                         {"ok": True, "already_recorded": False, "receipt": "receipts/resolution-2.json"})
        path = receipts / "resolution-2.json"
        self.assertEqual(json.loads(path.read_text(encoding="utf-8")), receipt)
        # Written once: a later receipt for the same revision leaves it as it was.
        self.assertTrue(json.loads(write(case, {**receipt, "recovered": True}).stdout)["already_recorded"])
        self.assertEqual(json.loads(path.read_text(encoding="utf-8")), receipt)
        # A recovered resolution at a later revision is its own receipt.
        recovered = {**receipt, "review_revision": 3, "recovered": True}
        self.assertEqual(json.loads(write(case, recovered, revision="3").stdout)["receipt"], "receipts/resolution-3.json")
        # Only the two receipts were added: data/fact-check.json, the gate approvals and the ingest marker are as they were.
        after = {path.relative_to(case): path.read_bytes() for path in case.rglob("*") if path.is_file()}
        self.assertEqual(set(after) - set(before), {Path("receipts") / "resolution-2.json", Path("receipts") / "resolution-3.json"})
        self.assertEqual({key: value for key, value in after.items() if key in before}, before)

        # The write checks the submission again under the case lock: a case changed since the check is refused.
        findings = case / "data" / "findings.json"
        findings.write_text(json.dumps({**json.loads(findings.read_text(encoding="utf-8")), "changed": True}), encoding="utf-8")
        self.assertIn("or the case changed since it was", write(case, {**receipt, "review_revision": 4}, revision="4", expect=2).stderr)
        self.assertIn("or the case changed since it was", check(case, expect=2).stderr)
        self.assertFalse((receipts / "resolution-4.json").exists())
        self.config.write_text(json.dumps({"knowledge_destination": {"mode": "solo"}}), encoding="utf-8")
        self.assertIn("not in newsroom mode", write(case, receipt, expect=2).stderr)
        self.assertIn("not in newsroom mode", check(case, expect=2).stderr)

    def test_the_release_and_case_review_steps_show_only_on_a_newsroom_case_whose_batch_was_submitted(self) -> None:
        case = self.submitted("released")
        seam = ROOT / "scripts" / "spotlight-orchestration.py"
        status = lambda: json.loads(self.run_seam("status", "--json", str(case), script=seam).stdout)
        # Submitted, not yet sealed: still the ingest note.
        unsealed = status()
        for field in ("newsroom_submitted", "newsroom_release", "newsroom_case_review"):
            self.assertNotIn(field, unsealed)
        self.run_seam("decide-ingest", "completed", str(case), script=seam)
        sealed = status()
        self.assertEqual(sealed["next_phase"], "complete")
        self.assertNotIn("newsroom_edition", sealed)
        # Sealed is not finished: the batch is in the newsroom's Case Review.
        submitted = sealed["newsroom_submitted"]
        for words in ("was submitted for the newsroom's Case Review", "The case is not finished",
                      "Do not tell the member the case is done", "tell them the batch is in Case Review", "approves it there",
                      "When the journalist says the reviewer handed decision flags back, follow `newsroom_case_review`",
                      "Once the journalist has approved the batch and asks for a publication review, follow `newsroom_release`"):
            self.assertIn(words, submitted)
        review = sealed["newsroom_case_review"]
        self.assertIn("`NODE_USE_ENV_PROXY=1 node harness/pi/src/newsroom-resolve.ts {CASE_DIR} --list`", review)
        for words in ("The step during the newsroom's Case Review",
                      "When the journalist says the reviewer handed decision flags back", "one flag at a time",
                      "Amend allows only accept_with_amendments", "Every decision needs a reason",
                      "`web_research` is true", "attach no evidence", "writes nothing into the case folder",
                      "Never edit data/fact-check.json", "`--send --revision N`", "Never edit or invent an ID",
                      "the journalist approves the batch there, not you", "in the background", "`SPOTLIGHT_SIGN_IN_URL: `",
                      "never send them again", "`stale`", "`not_applied`", "`refused`",
                      "Exit 0:", "Exit 2:", "Exit 3:", "Exit 4:", "Exit 5:"):
            self.assertIn(words, review)
        self.assertNotIn("token", review.lower())
        note = sealed["newsroom_release"]
        self.assertIn("`NODE_USE_ENV_PROXY=1 node harness/pi/src/newsroom-release.ts {CASE_DIR} --list`", note)
        for words in ("The step after the newsroom's Case Review", "approved the batch in the newsroom", "`--select ID...`", "`--all`", "Never edit or invent an ID",
                      "records left out of it stop being public", "in the background", "`SPOTLIGHT_SIGN_IN_URL: `",
                      "Exit 0:", "Exit 2:", "Exit 3:", "Exit 4:", "Exit 5:"):
            self.assertIn(words, note)
        self.assertNotIn("token", note.lower())
        # A solo install's status carries nothing more.
        solo = self.root / "solo-config.json"
        solo.write_text(json.dumps({"knowledge_destination": {"mode": "solo"}}), encoding="utf-8")
        plain = subprocess.run([sys.executable, str(seam), "status", "--json", str(case)], capture_output=True, text=True,
                               env={**os.environ, "SPOTLIGHT_CONFIG": str(solo)})
        self.assertEqual(plain.returncode, 0, plain.stderr)
        for field in ("newsroom_submitted", "newsroom_release", "newsroom_case_review"):
            self.assertNotIn(field, json.loads(plain.stdout))
        # A completed case whose ingest went elsewhere gets no note.
        from spotlight_orchestration import cli
        elsewhere = self.root / "elsewhere"
        (elsewhere / "data").mkdir(parents=True)
        (elsewhere / "data" / "ingestion.json").write_text(json.dumps({"status": "completed", "destination": "wiki"}), encoding="utf-8")
        completed = {"status": "completed", "next_phase": "complete", "ingest": {"state": "completed", "resume_at": "complete"}}
        previous = os.environ.get("SPOTLIGHT_CONFIG")
        os.environ["SPOTLIGHT_CONFIG"] = str(self.config)
        try:
            self.assertEqual(cli._with_newsroom_note(completed, str(elsewhere)), completed)
            (elsewhere / "data" / "ingestion.json").write_text(json.dumps({"status": "completed", "destination": "newsroom"}), encoding="utf-8")
            noted = cli._with_newsroom_note(completed, str(elsewhere))
            self.assertEqual(set(noted) - set(completed), {"newsroom_submitted", "newsroom_release", "newsroom_case_review"})
            # A case at Ingest gets the ingest note only.
            at_ingest = {"status": "active", "next_phase": "ingest"}
            self.assertEqual(set(cli._with_newsroom_note(at_ingest, str(elsewhere))) - set(at_ingest), {"newsroom_edition"})
            declined = {**completed, "ingest": {"state": "declined", "resume_at": "complete"}}
            self.assertEqual(cli._with_newsroom_note(declined, str(elsewhere)), declined)
        finally:
            if previous is None:
                os.environ.pop("SPOTLIGHT_CONFIG", None)
            else:
                os.environ["SPOTLIGHT_CONFIG"] = previous

    def keep_ids(self, case: Path, ids: list[str], expect: int = 0) -> subprocess.CompletedProcess[str]:
        return self.run_with("ids", str(case), payload={"ids": ids}, expect=expect)

    @staticmethod
    def service_ids(count: int, start: int = 1) -> list[str]:
        return [f"00000000-0000-4000-8000-{number:012d}" for number in range(start, start + count)]

    def test_each_record_keeps_one_newsroom_id_and_the_batch_is_prepared_under_the_services_ids(self) -> None:
        case = self.build("request", "ingest", "--clean", "--activated", "--proposal")
        approved = json.loads((case / "data" / "knowledge-batch.json").read_text(encoding="utf-8"))
        kept_file = case / "data" / "newsroom-ids.json"
        out = self.root / "request.json"
        # Nothing is kept before the member requested ingestion.
        self.assertIn("ingestion has not been requested", self.keep_ids(case, [], expect=2).stderr)
        self.request_ingest(case)
        # A record with no newsroom id cannot be sent.
        self.assertIn("no newsroom id is kept", self.request(case, expect=2).stderr)
        self.assertIn("UUID4", self.keep_ids(case, ["claim:1"], expect=2).stderr)
        missing = json.loads(self.keep_ids(case, []).stdout)["missing"]
        self.assertGreater(missing, len(approved["claims"]))
        self.assertFalse(kept_file.exists())
        # Too few ids: the rest are still needed. An id already kept is not given to a second record.
        first, rest = self.service_ids(1), self.service_ids(missing - 1, start=2)
        self.assertEqual(json.loads(self.keep_ids(case, first).stdout)["missing"], missing - 1)
        self.assertEqual(json.loads(self.keep_ids(case, first + rest).stdout)["missing"], 0)
        kept = json.loads(kept_file.read_text(encoding="utf-8"))["record_ids"]
        self.assertEqual(sorted(entry["uuid"] for entry in kept), sorted(first + rest))
        # A record keeps its id: more ids change nothing.
        before = kept_file.read_bytes()
        self.assertEqual(json.loads(self.keep_ids(case, self.service_ids(3, start=900)).stdout)["missing"], 0)
        self.assertEqual(kept_file.read_bytes(), before)

        self.run_seam("request", str(case), "--case-id", "case-uuid", "--batch-id", "batch-uuid", "--out", str(out))
        built = json.loads(out.read_text(encoding="utf-8"))
        request = built["request"]
        self.assertEqual((request["case_id"], request["batch_id"]), ("case-uuid", "batch-uuid"))
        claim_ids = {entry["id"]: entry["uuid"] for entry in kept if entry["type"] == "claim"}
        self.assertEqual([claim["id"] for claim in request["claims"]], [claim_ids[claim["id"]] for claim in approved["claims"]])
        # The key the intent is recorded under is the sha256 of exactly what is sent.
        canonical = json.dumps(request, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        self.assertEqual(built["request_sha256"], hashlib.sha256(canonical).hexdigest())

        # A new version of a record the newsroom holds under an id this case never kept is not given a new one.
        revised = {**approved, "claims": [{**approved["claims"][0], "id": "claim:revised-elsewhere", "version": 2}]}
        (case / "data" / "knowledge-batch.json").write_text(json.dumps(revised), encoding="utf-8")
        self.assertIn("claim:revised-elsewhere, which this batch revises", self.keep_ids(case, self.service_ids(1, start=950), expect=2).stderr)
        self.assertEqual(kept_file.read_bytes(), before)
        # Without an approved batch there is nothing to send.
        (case / "data" / "knowledge-batch.json").unlink()
        refused = self.run_seam("request", str(case), "--case-id", "case-uuid", "--batch-id", "batch-uuid", "--out", str(out), expect=2)
        self.assertIn("data/knowledge-batch.json is missing", refused.stderr)

    def test_an_install_config_present_but_malformed_refuses_instead_of_meaning_solo(self) -> None:
        case = self.build("malformed-config", "ingest", "--clean", "--activated", "--proposal")
        for content, reason in (({"knowledge_destination": "newsroom"}, "knowledge_destination must be an object"),
                                ({"knowledge_destination": {"mode": None}}, 'knowledge_destination.mode must be "solo" or "newsroom"'),
                                ("{not json", "the install config cannot be read")):
            self.config.write_text(content if isinstance(content, str) else json.dumps(content), encoding="utf-8")
            self.assertIn(reason, self.request(case, expect=2).stderr, content)

    def test_the_ingest_page_shows_a_refused_submissions_reasons(self) -> None:
        case = self.build("pages", "ingest", "--clean", "--activated")
        seam = ROOT / "scripts" / "spotlight-orchestration.py"
        (case / "data" / "newsroom-submission.json").write_text(json.dumps({"schema_version": "1.1", "state": "blocked",
            "integrity_failures": [{"check": "service", "reason": "evidence[0].content_sha256: does not match"}]}), encoding="utf-8")
        ingest = json.loads(self.run_seam("review-view", "ingest", str(case), script=seam).stdout)
        self.assertEqual(ingest["content"]["submission"]["reasons"], ["evidence[0].content_sha256: does not match"])

class StartCaseReviewInput(unittest.TestCase):
    """scripts/newsroom_batch.py: a Batch 1.1 as the newsroom service's start_case_review input."""

    PROVENANCE = {"method": "journalist"}

    IDS = {("evidence", "ev:1"): "uuid-ev", ("source_expression", "sx:1"): "uuid-sx",
           ("claim", "claim:1"): "uuid-claim", ("assessment", "as:1"): "uuid-as"}

    def convert(self, batch: dict[str, Any], record_ids: dict[tuple[str, str], str]) -> dict[str, Any]:
        import newsroom_batch
        return newsroom_batch.start_case_review_input(batch, "case-uuid", "batch-uuid", record_ids)

    def test_records_carry_their_newsroom_ids_and_typed_references(self) -> None:
        request = self.convert({
            "schema_version": "1.1", "batch_id": "local-batch", "case_id": "local-case",
            "source_expressions": [{"id": "sx:1", "version": 1, "text": "Acme paid Doe.", "language": "en", "direct_quote": True,
                                    "origin_ref": {"type": "evidence", "id": "ev:1", "version": 1, "derivative_id": "text"},
                                    "provenance": self.PROVENANCE}],
            "evidence": [{"id": "ev:1", "version": 1, "provenance": self.PROVENANCE}],
            "claims": [{"id": "claim:1", "version": 1, "proposition": "Acme paid Doe.",
                        "origin": {"project": "local-case", "finding_id": "F1"},
                        "origin_source_expression_ref": {"id": "sx:1", "version": 1}, "provenance": self.PROVENANCE}],
            "assessments": [{"id": "as:1", "version": 1, "claim_ref": {"id": "claim:1", "version": 1}, "verdict": "verified",
                             "basis_refs": [{"type": "source_expression", "id": "sx:1", "version": 1}],
                             "flags": [{"code": "proposition_drift"}], "provenance": self.PROVENANCE}],
        }, self.IDS)
        sx = {"id": {"type": "source_expression", "uuid": "uuid-sx"}, "version": 1}
        self.assertEqual(request, {
            "case_id": "case-uuid", "batch_id": "batch-uuid",
            "evidence": [{"id": "uuid-ev", "version": 1, "provenance": self.PROVENANCE}],
            "source_expressions": [{"id": "uuid-sx", "version": 1, "text": "Acme paid Doe.", "language": "en", "is_direct_quote": True,
                                    "origin_ref": {"id": {"type": "evidence", "uuid": "uuid-ev"}, "version": 1, "derivative_id": "text"},
                                    "provenance": self.PROVENANCE}],
            "claims": [{"id": "uuid-claim", "version": 1, "proposition": "Acme paid Doe.", "finding_id": "F1",
                        "origin_source_expression_ref": sx, "provenance": self.PROVENANCE}],
            "assessments": [{"id": "uuid-as", "version": 1, "claim_ref": {"id": {"type": "claim", "uuid": "uuid-claim"}, "version": 1},
                             "verdict": "verified", "basis_refs": [sx], "provenance": self.PROVENANCE}],
        })

    def test_a_later_version_and_a_reference_to_a_record_outside_the_batch_carry_the_ids_the_case_kept(self) -> None:
        request = self.convert({
            "claims": [{"id": "claim:1", "version": 2, "proposition": "Acme paid Doe twice.",
                        "origin_source_expression_ref": {"id": "sx:1", "version": 1}, "provenance": self.PROVENANCE}],
        }, self.IDS)
        self.assertEqual(request["claims"], [{
            "id": "uuid-claim", "version": 2, "proposition": "Acme paid Doe twice.",
            "origin_source_expression_ref": {"id": {"type": "source_expression", "uuid": "uuid-sx"}, "version": 1},
            "provenance": self.PROVENANCE}])

    def test_a_record_with_no_newsroom_id_is_refused_by_name(self) -> None:
        import newsroom_batch
        with self.assertRaisesRegex(newsroom_batch.Refused, r"claims\[0\]\.origin_source_expression_ref.*source_expression sx:9"):
            self.convert({"claims": [{"id": "claim:1", "version": 1,
                                      "origin_source_expression_ref": {"id": "sx:9", "version": 1}, "provenance": self.PROVENANCE}]}, self.IDS)


if __name__ == "__main__":
    unittest.main()
