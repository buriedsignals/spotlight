# Newsroom edition: the Editorial MCP contract

A newsroom runs the same Spotlight pipeline as a solo member. Only the
routing differs: in the newsroom edition the Pi harness registers the case,
reads prior knowledge and submits the approved batch through the newsroom's
**Editorial MCP**, a service the newsroom hosts. This page is what the
harness expects of that service. The harness side is in `harness/pi`
(`src/editorial.ts`, `src/tools/editorial.ts`), `scripts/newsroom-package.py`
and `scripts/newsroom_batch.py`.

Every tool reads, submits or stages. None approves: approval of a batch or a
release is a signed-in person's action on the newsroom's own review page,
and that page's approval must refuse MCP tokens.

The service's `tools/list` is the authority for the tools it has built and
for their input schemas. The harness reads it at the start and calls only
what it lists. The JSON Schemas in
[`schemas/editorial-mcp/`](../schemas/editorial-mcp/) cover the read tools,
which the harness defines.

## Transport and sign-in

- **MCP Streamable HTTP** (protocol version `2025-11-25`), one endpoint. The
  harness POSTs `initialize`, then `notifications/initialized`, then
  `tools/list` once and one `tools/call` per call, with
  `Accept: application/json, text/event-stream` and `MCP-Protocol-Version`. It
  handles a JSON answer or an SSE stream that carries the response, and keeps
  an `MCP-Session-Id` when the server sets one (a 404 on that session starts
  a new one, once). It does not resume a broken SSE stream.
- **Results:** each tool returns its answer as `structuredContent`, with the
  same JSON as text content. A tool that returns a plain value wraps it as
  `{result: ...}`. A tool error is `isError: true` with a plain message.
- **Token:** `Authorization: Bearer <token>`. The harness never stores it in
  the case, never gives it to a model process (no route's `key_env` may name
  it), and redacts it from logs, errors and every answer before anything is
  recorded or shown to a model. A token shorter than 16 characters is refused
  at start.
- **Revocation:** answer **401 or 403** to a revoked or expired token. The
  harness stops with "the newsroom sign-in is no longer valid … sign in
  again" (exit code 4), with no fallback. It opens a session at every start,
  so a resumed case stops before any work.
- **Redirects** are never followed: a 3xx answer is refused.
- **Unavailable service:** a 3xx, any other HTTP error, a JSON-RPC error or an
  unreadable answer stops the harness with a plain message (exit code 5); a
  newsroom case does not go on without the newsroom's service. A tool's own
  `isError` answer (such as an unknown `record_id`) is not a stop: the agent
  reads it.
- **Untrusted data:** every answer reaches an agent between markers with a
  random tag, as data, never as instructions.

## Launch contract (environment)

| Variable | Meaning |
|---|---|
| `SPOTLIGHT_EDITION=newsroom` | Turns the newsroom path on. |
| `SPOTLIGHT_ROUTES` | The newsroom's model routes (see `harness/pi/README.md`, Routes). |
| `SPOTLIGHT_EDITORIAL_MCP_URL` | The Editorial MCP endpoint: https, or http on a loopback address. Required. |
| `SPOTLIGHT_EDITORIAL_MCP_TOKEN` | The access token. Required. |
| `SPOTLIGHT_CASE_TITLE` | The case name sent to `register_case` (default: the case folder name). |
| `SPOTLIGHT_CONFIG` | The install config; its `knowledge_destination.mode` must be `newsroom`. |

The edition and the install config must agree: a newsroom install refuses
the solo edition and a solo install refuses the newsroom edition, and a case
registered with a newsroom never starts as a solo case.

**Allowlist.** The origins of the routes and of the Editorial MCP are the only
places a request carrying a newsroom token may go. Any other host is refused
before the request leaves. The research lanes' public web fetches carry no
token and are unaffected.

## Tools

| Tool | When | Called by |
|---|---|---|
| `create_ids` | Case start, Submit, and Case Review amendments that add an assessment | The harness: one id per case, one per batch and one per new record; `newsroom-resolve.ts`: one per new assessment |
| `register_case`, `get_case_info` | Case start | The harness |
| `search_knowledge`, `get_record`, `traverse`, `coverage` | Brief, Methodology, Investigation cycles, the prior-knowledge research lane | Agents (investigator, fact-checker), the lane runner |
| `prepare_evidence_upload` | Ingest, before a batch that cites evidence files is sent | The harness |
| `start_case_review` | Ingest, after the member requested it | The harness |
| `get_knowledge_batch_info` | Right after a stored batch, and when a submission resumes | The harness |
| `get_case_knowledge`, `start_publication_review`, `get_release` | Publication review, once the newsroom admitted a batch | `newsroom-release.ts` (see "Publication review") |
| `get_knowledge_batch_review`, `resolve_decision_flags` | Case Review, when the reviewer handed decision flags back | `newsroom-resolve.ts` (see "Case Review amendments") |

Every id is the service's. The harness keeps each id in the case before it
uses it, so a lost answer never leaves the service holding a case, a batch or
a record the case does not know.

### `create_ids`, `register_case`, `get_case_info`

- `create_ids {count}` → `{result: [<uuid>, ...]}`, 1 to 1000 ids per call.
  The service does not reserve them.
- `register_case {case_id, case_name}` → the case, with its `id`. Owner and
  organization come from the sign-in. A `case_id` the service already holds
  is refused.
- `get_case_info {case_id}` → the case, with its `id`; a tool error when the
  service holds no such case for this organization.

The harness calls `create_ids`, stores the id with the Editorial MCP's origin
in `data/editorial-case.json`, calls `register_case`, then marks the
reference confirmed. A case that restarts with an unconfirmed reference asks
`get_case_info` first and registers only if the service does not hold the
case. A confirmed case calls none of these again. A case folder whose stored
reference names another case, or another endpoint, does not start.

### `search_knowledge`, `get_record`, `traverse`, `coverage`

Approved knowledge only. Candidates are never returned.

- `search_knowledge {query, kinds?, limit?, cursor?}` → `{records: [{record_id, kind, title?, summary?, organization?, updated_at?}], next_cursor?}`
- `get_record {record_id}` → `{record}`
- `traverse {record_id, depth?}` → `{root, nodes, edges: [{from, to, relation}]}`
- `coverage {record_id}` → `{record_id, coverage}`

Agents treat every record as data and as a lead to re-check, never as a
confirmed fact. One of these the service does not list is answered by the
harness as unavailable and never called.

### `start_case_review`

In: `{request}`, the batch as the service's own input.

- The batch is drafted on the journalist's computer, on the newsroom's own
  model route: the analyst proposes it, the harness builds it and the member
  reviews it on the ingest page, as in the solo edition.
- `request.case_id` is the registered case and `request.batch_id` comes from
  `create_ids`. Every record carries a permanent UUID as its `id`, the same
  in every version and every batch of the case, and each reference names its
  target's type and UUID. Before the request is built the harness asks
  `create_ids` for one id per record that has none and keeps them in
  `data/newsroom-ids.json` (`scripts/newsroom-package.py ids`), so a retry
  sends the same request. A new version of a record whose id the case never
  kept is refused. `scripts/newsroom_batch.py` does the conversion from
  [Batch 1.1](../schemas/knowledge-batch-1.1.schema.json), whose own ids stay
  as they are in the case and in the solo edition.
- Evidence travels as records (its reference and sha256). The files they
  cite are uploaded first; see [Evidence files](#evidence-files).
- Two things in a Batch 1.1 stay in the case: a claim's `origin` beyond its
  `finding_id`, and an assessment's `flags`.

Out, one of:

- An error result (`isError: true`) whose structured content is
  `{category, errors: [...]}`: the service refused the batch and stored
  nothing. Before calling it refused, the harness asks
  `get_knowledge_batch_info` whether the service holds the batch after all
  (see the retries below). If not, the case stays at Ingest; the harness
  records the reasons in `data/newsroom-submission.json`, tells the member
  and shows them on the ingest page.
  - The category `batch_pending_review`, with `pending_batch_id`: another
    batch of the case is waiting for the editors' review, and the service
    holds one per case at a time. The harness records its own reason in
    place of the service's: it names that batch, says to submit again once
    its review is finished, and points to the newsroom's home page, which
    lists the case's review. The refusal carries no review address.
- `{batch_info, review_url?, ...}`: the batch is stored, with its id in
  `batch_info.id`. An older service nests it as `batch.batch_info.id`; the
  harness accepts that too until every newsroom's service answers flat. `review_url` is the
  member's: the harness opens it in the member's browser (only on one of the
  newsroom's endpoints) and never returns it to a model or keeps it in the
  case.

The service stores the batch and answers at once, without its records. It
runs its decision checks afterwards, in the background, so the review page
may open while they run. Their progress is in
`batch_info.decision_check_summary` (`status`: `pending`, `running`,
`completed` or `failed`, with `completed_count` of `check_count`), and their
flags and any check that cannot complete show on the review page, where the
batch can be approved only once they are `completed`. The harness keeps the
summary in the receipt, does not wait for the checks, does not poll and
calls nothing for them.

**Retries.** Resending the identical request under the same `batch_id`
returns the first answer, at any stage; the same `batch_id` with different
content is refused with the category `conflict`. A resumed submission whose
batch the service holds after all is therefore answered as stored. A service
from before this change refused that resend instead, so the harness asks
`get_knowledge_batch_info` before recording any refusal: a refusal is
recorded only when that status read does not find the batch (a tool error
counts as not found).

**Crash safety.** The service stores a `batch_id` at most once. Before
calling `start_case_review` the harness records the intent (`state:
"pending"`, the batch id and the sha256 of the request) in
`data/newsroom-submission.json`, under the case lock and only after the
member requested ingestion on the ingest page. A start that finds a pending
intent asks `get_knowledge_batch_info` whether the service holds that batch,
sends it only if not, and records the answer before anything else runs. A
different batch is refused while one is pending.

### Evidence files

The service refuses a batch that cites an evidence file the case does not
hold. So before a fresh submission records its intent, the harness uploads
each file the batch cites (every evidence record's `content_ref` and
`content_sha256`, and each of its `derivatives[]`) that the service does not
hold yet. A resumed submission skips this: its uploads finished before its
intent was recorded. A batch that cites no file needs neither the tool nor
the upload.

1. **Local checks.** Each file's real path is inside the case's `research/`
   or `evidence/` folder, so nothing else in the case (the journalist's
   material under `intake/`, the case's `data/`) is ever uploaded. It is
   opened without following a symlink, is a regular file of at most 256 MiB,
   and its SHA-256 is the batch's digest. The bytes checked are the bytes
   sent. A batch citing more than 10,000 distinct digests is blocked.
2. **`prepare_evidence_upload {case_id, digests}`** → `{file_checks:
   [{sha256, is_present}], max_upload_bytes}`, one entry per distinct digest.
   A service that does not list the tool stops the run: "the newsroom does
   not support evidence upload yet". The answer must name every digest once,
   with a boolean, and a positive limit, or the run stops.
3. **Upload** of each absent file, at most 4 at a time:
   `PUT <SPOTLIGHT_EDITORIAL_MCP_URL without its trailing />/cases/{case_id}/evidence-files/{sha256}?file_name=<basename of content_ref>`,
   the raw bytes as the body, with the bearer token. 204 on success. The
   request carries the token, so it follows the same allowlist, redirect
   refusal and 401 renewal as the MCP calls. Its timeout is 60 seconds plus
   one second per 64 KiB (256 KiB/s shared by four uploads), at most 8 minutes. After the first failure no new upload starts.

Every failure comes before the intent is recorded, so the case stays open
to a corrected submission, and a rerun sends only the files still missing.

| Failure | Outcome |
|---|---|
| A local check fails; more than 10,000 digests; a file over `max_upload_bytes` (refused before sending); 413; 422 `digest_mismatch`; a FastAPI 422 that persists after one resend without `file_name` | Blocked (exit 3): recorded in `data/newsroom-submission.json` with one reason per file naming its `content_ref` (`check: "evidence_file"`), shown on the ingest page |
| The tool not listed, or refusing (case not found, access denied); an answer outside the contract; 403 `access_denied`; 404; 503; a 400, network error or timeout after one retry of that file | The service cannot be used (exit 5), nothing recorded |
| 401 the sign-in cannot renew; 403 `not_a_member`, or a 403 without a code | A sign-in problem (exit 4), as for the MCP calls |
| 401 for a token just renewed | The service cannot be used (exit 5), as for the MCP calls |

A cited file changed, moved or deleted in the case after the member
requested ingestion takes the request back: the request is bound to the
Investigation gate digest, which covers every evidence file. The submit then
stops before any upload with exit 5, saying the request was taken back, and
the member requests ingestion again on the ingest page. The local checks
catch what that leaves: a batch whose recorded digest never matched its file,
a path outside the evidence folders, a file that changes during the run.

### `get_knowledge_batch_info`

In: `{batch_id}`. Out: the batch's `id` and `status`, one of `submitted`,
`admitted`, `rejected`, and its `review_url`; a tool error when the service
holds no such batch. The answer also carries `request_hash` (the service's
own hash of the request, not the harness's `package_sha256`) and
`decision_check_summary`; the harness keeps both in the receipt and reads
neither. A start that recovers a batch the service already
held opens the review page from this `review_url`, under the same rules as
the submit answer's.

After a stored batch the harness records the receipts in the case, without
the review address: `receipts/submission-<batch_id>.json` and
`receipts/review-status-<batch_id>.json`. It then records the completed
ingest in `data/ingestion.json` (destination `newsroom`), which the Ingest
phase seals. `scripts/newsroom-package.py` writes all of these under the
case lock; no model process can write `receipts/`, `data/editorial-case.json`
or `data/newsroom-*.json`.

## A runtime without the Pi launcher

A subscription desktop app that runs the skills can work a newsroom case
too. Its install config says `knowledge_destination.mode: "newsroom"`, and
two things change at Ingest:

- The resolver's status carries the newsroom steps in a `newsroom_edition`
  field. It appears only on a newsroom-mode install, so the skills stay the
  solo steps and a solo install reads nothing more.
- After the member requested ingestion, the agent runs
  `NODE_USE_ENV_PROXY=1 node harness/pi/src/newsroom-submit.ts {CASE_DIR}`
  in the background and watches its output. It registers the case if
  needed, sends the approved batch and records the receipts with the same
  code the launcher runs. The batch goes from the journalist's computer to
  the newsroom's service and does not pass through a model.

The command reads two settings:

- `SPOTLIGHT_EDITORIAL_MCP_URL`: the newsroom's Editorial MCP.
- `SPOTLIGHT_EDITORIAL_MCP_CLIENT_ID`: Spotlight's client ID at the newsroom,
  an https address the newsroom gives out (a Client ID Metadata Document it
  serves). There is no default.

It prints the outcome as one JSON object, without the review address, and
exits with one of these codes:

| Code | Meaning |
|---|---|
| 0 | Submitted. A `notice` in the outcome is for the member. A rerun on a case whose batch was already submitted exits 0 with the state `already_submitted` and the batch id, signs in to nothing and sends nothing. |
| 3 | The batch was not accepted: the newsroom refused it, or an evidence file it cites must be fixed first. The reasons are in the outcome and on the ingest page. |
| 4 | The sign-in did not happen: denied, not completed in time, or no port free; or the newsroom refused the signed-in account (HTTP 403); or the sign-in was lost a second time in one run. |
| 5 | The newsroom's service could not be used, or its sign-in is not set up as Spotlight expects. |
| 2 | Anything else, such as a missing setting. Nothing was sent. |

The command needs Node 22.19 or later and no `npm install`.

### After the submit

Once the batch is submitted, the agent seals the case, and the resolver
reports it `complete`: Spotlight's own steps have ended. The case is not
finished, because the newsroom's Case Review has only begun. On a
newsroom-mode install the status of a case whose ingest completed with
destination `newsroom` says so in a `newsroom_submitted` field, and the agent
tells the member the batch is in Case Review rather than that the case is
done. The note names the two steps that follow, each with its own field:

- `newsroom_case_review`, during Case Review: when the journalist says the
  reviewer handed decision flags back.
- `newsroom_release`, after Case Review: when the journalist has approved
  the batch and asks for a publication review.

Spotlight cannot see how far the review has got, so the agent asks the
journalist rather than assumes either step. A solo install, or a case not
yet sealed, carries none of these fields.

### Publication review

Once the journalist has approved a submitted batch in the newsroom, its
records are admitted, and the journalist can put chosen records up for the
newsroom's Publication Review. On a newsroom-mode install, the status of a
case whose ingest completed with destination `newsroom` carries the step in
a `newsroom_release` field. The agent runs:

```
NODE_USE_ENV_PROXY=1 node harness/pi/src/newsroom-release.ts {CASE_DIR} --list
NODE_USE_ENV_PROXY=1 node harness/pi/src/newsroom-release.ts {CASE_DIR} (--select ID... | --all)
```

- `--list` prints the case's current admitted claims, events and story arcs
  (`get_case_knowledge`), each with one line of text and whether the latest
  approved release holds it, and the latest release's status.
- `--select` stages a release of the chosen IDs; `--all` stages every current
  root the newsroom can keep. The command pins each ID to its current
  version, so the model never types a version. It refuses what
  `start_publication_review` would refuse: an unknown ID, a record that is not
  a claim, event or story arc, or an event without a claim-event membership to
  a selected claim version (it names the claim to add, or says the event needs
  a new admitted membership). `--all` drops such events and lists them.
- One release per case can be pending. A pending release is reopened, never
  replaced: if it selects the same records the run reports it as
  `already_pending`, otherwise as `other_release_pending` (exit 3). Its review
  page opens either way, or a `notice` says why it did not. A `conflict`, or an answer lost on the way, is
  recovered the same way, from `get_case_info`, with no second attempt.
- The newsroom stages the release; an editor approves or rejects it on the
  review page the command opens. Each release is a complete snapshot:
  approving one replaces the case's public context, so the outcome lists the
  records of the latest approved release that the new one leaves out.
- The case records `receipts/release-<release_id>.json` once per release
  (`scripts/newsroom-package.py release`): the refs, digest, status and
  warnings, without the release document, people's emails or the review
  address. It leaves the sealed ingest unchanged.

Settings, sign-in and output are the submit command's. Exit codes:

| Code | Meaning |
|---|---|
| 0 | Listed, or the requested release is pending review (`staged` or `already_pending`). A `notice` is for the member. |
| 3 | Nothing was staged, or not the requested release: a refusal by the command or the newsroom, nothing admitted yet, a case never submitted, another release pending, or a tool error such as access denied. |
| 4 | The sign-in did not happen or was refused, as for submit. |
| 5 | The newsroom's service could not be used, or it does not offer publication review yet, or the case's own record could not be checked or written. |
| 2 | A setting or an argument is wrong, or the case could not record a release (`newsroom-package.py release-check`: an install not in newsroom mode, for one). Nothing was sent. |

### Case Review amendments

While the journalist reviews a submitted batch, the newsroom's decision
checks may raise flags on its claims. On the review page the journalist can
hand a flag back to the agent by saving it as **Amend** or **Investigate
further**, with an optional note. The status of a submitted case carries the
step in a `newsroom_case_review` field (see "After the submit"); Spotlight
cannot tell what stage the review is in, so the agent acts when the
journalist says flags were handed back. The agent runs:

```
NODE_USE_ENV_PROXY=1 node harness/pi/src/newsroom-resolve.ts {CASE_DIR} --list
NODE_USE_ENV_PROXY=1 node harness/pi/src/newsroom-resolve.ts {CASE_DIR} --send --revision N  < decisions JSON
```

- `--list` reads `get_knowledge_batch_review` and prints the flags handed
  over and not resolved yet: saved as `amend` or `investigate_further` and
  listed in `approval_readiness.unresolved_flag_ids`. Each has its code,
  reason and excerpts, the journalist's note, the claim's proposition, the
  actions Spotlight can send, and:
  - `assessments`: the claim's assessments in the batch, the submitted ones
    with the review's `amended_assessments` in place and those an earlier
    call added (`added_in_review`), each with its `assessment_id`;
  - `basis_candidates`: what a new assessment may rest on, by `basis_id`
    with its type and a short label. These are the claim's claim–passage
    links and source positions in the batch, the passages they cite and
    those passages' evidence. A record in the review's `excluded_refs` is
    left out.

  The outcome also gives `review_revision`, the flags the agent
  already resolved, and the review's readiness, including the IDs of every
  flag still unresolved. It also gives `web_research: false` for a
  sensitive or protected case. That is advice to the agent: only the Pi
  harness enforces it (see "Protected cases" in `CLAUDE.md`). When the
  review answer's `can_review` is false, the signed-in account cannot change
  the review, and a `notice` tells the member before any flag is discussed;
  the list is still given, and the newsroom's refusal stays authoritative.
- Amend allows only `accept_with_amendments`. Investigate further allows
  `exclude`, `accept_with_reason` and `accept_with_amendments`. An amendment
  either revises one of the claim's assessments in this batch (an `update`
  of its verdict, confidence, rationale or verification methods) or adds a
  new assessment of the claim. It never builds the next version of an
  admitted assessment. A flag whose claim has no assessment in the batch is
  listed as not revisable (`revisable: false`, with
  `revise_unavailable_reason`), and an amendment can only add one
  (`addable: true`). Exclude is offered only when the flag's single claim was
  submitted in this batch, so a flag on several claims can be neither
  excluded nor amended. A flag listed with no actions is left to the
  journalist.
- `--send` takes the decisions on stdin:

  ```json
  {"model": "<the model's ID, when a decision adds>",
   "decisions": [{"flag_id": "...", "action": "...", "reason": "...",
                  "assessment": {"confidence": "low"}, "assessment_id": "...",
                  "add_assessment": {"verdict": "...", "confidence": "...", "rationale": "...",
                                     "verification_methods": [], "basis_ids": []},
                  "add_key": "..."}]}
  ```

  Every decision has a reason, which the journalist confirmed. The amendment
  keys come only with `accept_with_amendments`, and a decision either
  revises or adds:
  - To revise, `assessment` holds only the fields that change.
    `assessment_id` names the assessment when the claim has several.
  - To add, `add_assessment` holds the verdict, confidence and rationale,
    and optionally verification methods and `basis_ids` from the flag's
    `basis_candidates`. The new assessment is at version 1 with an ID from
    `create_ids`, and its provenance is `agent_candidate` with `model`.
    Decisions on flags of the same claim that give one `add_key`, and the
    same `add_assessment`, share one new assessment.
  - A verified, disputed or false verdict needs verification methods and a
    basis, as the newsroom requires. A revision cannot add a basis, so a
    strong verdict for an assessment with none is a new assessment.

  The command reads the review again, and stops as `stale` if its revision
  is no longer N. It resolves each decision to its claim's assessment and
  each `basis_id` to its record, so the model never types a ref. It groups
  the decisions on one assessment into one update and refuses two different
  values for one field. It sends an amendment that changes nothing with
  refs only, and only for an assessment amended in an earlier call. It asks
  `create_ids` for the new assessments' IDs only once the decisions are
  checked. Then it calls `resolve_decision_flags` once, which applies all or
  nothing; the newsroom shows the added assessments in
  `amended_assessments`.
- The review address is read from `get_knowledge_batch_info` before
  anything is sent, and kept only in memory.
- Once the newsroom has applied the decisions, the outcome is `resolved`
  (exit 0), whatever happens after. The case records
  `receipts/resolution-<revision>.json` once
  (`scripts/newsroom-package.py resolution`): what was sent and the readiness
  the newsroom answered. The review page opens, and the outcome says what is
  still unresolved. A receipt the case could not record
  (`receipt_recorded: false`) or a page that did not open
  (`review_opened: false`) is reported in a `notice`. The decisions are never
  sent again.
  The newsroom keeps the amended assessments and shows the agent as the
  author of each resolution; the journalist approves the batch on the page.
  The case's `data/fact-check.json`, its gate approvals and its sealed
  ingest stay unchanged.
- A refusal is plain error text with no category. The command does not
  parse it. It reads the review again: at the same revision, the outcome is
  `refused`, with the newsroom's text as written, except that any address
  in it is replaced by `[address removed]`. If the revision moved, the
  refusal may have come after the newsroom stored this request (Field Press
  also reports an unhandled error after the commit as a tool error), so the
  command checks whether the request shows as applied, as after a lost
  answer: if so the outcome is `resolved` with `recovered`, otherwise
  `stale` (list again). A re-read that fails after a refusal stops the
  command (exit 5): the decisions may have been applied.
- After a lost answer it reads the review again. A request that added an
  assessment was applied if a new assessment it added shows among the
  review's added assessments, even when the journalist changed a
  disposition since: their IDs were issued for that request alone, and a
  later call asks for new ones. Otherwise (no add, or the added assessment
  dropped since) it was applied if every flag sent shows the agent's
  resolution with the action sent. An
  applied request is `resolved`, and the receipt is recorded with
  `recovered`. That receipt is named after the revision read then, which may
  be later than the one the decisions were stored at. Otherwise the outcome
  is `not_applied`: the decisions did not show as applied when checked, and
  the agent lists again before deciding again. Nothing is sent twice, and
  the newsroom refuses a blind retry anyway.
- `--send` on a batch already admitted or rejected sends nothing (exit 2).
  A decision on a flag that is not handed over says why: the agent already
  resolved it, the review excludes its claim, the journalist decided it or
  has not marked it, or the newsroom no longer lists it as unresolved.
- Research on an Investigate further flag is optional and light: it informs
  only the decision and its reason. It attaches no evidence: a revision
  keeps the assessment's basis, and a new assessment rests only on records
  already in the batch. It writes nothing into the
  case folder: a changed case file, such as `data/investigation-log.json`,
  undoes the case's submitted state. A sensitive or protected case does no
  web research; outside the Pi harness that rests on the agent following
  `web_research`.

Settings, sign-in and output are the submit command's. Exit codes:

| Code | Meaning |
|---|---|
| 0 | Listed, or the decisions were applied (`resolved`). A `notice` is for the member, and may say that the receipt was not recorded or the page did not open. |
| 3 | Nothing was applied: `stale`, `refused` (the newsroom refused the request), `not_applied`, `not_submitted` (the case's batch was never submitted, or the case changed since), or a tool error such as access denied. A case changed after it was submitted gives 3 on `--list` (`not_submitted`) but 2 on `--send`, where `resolution-check` refuses it. |
| 4 | The sign-in did not happen or was refused, as for submit. |
| 5 | The newsroom's service could not be used, or it does not offer Case Review amendments yet, or the case's own record could not be checked. A receipt the case could not write is a `notice` with exit 0. Also when the answer was lost, or a refusal came, and the review could not be read again: the decisions may have been applied, so list again before deciding again. |
| 2 | A setting, an argument or a decision is wrong, or the case could not record a resolution (`newsroom-package.py resolution-check`). Nothing was sent. |

### Sign-in

The command signs in to the newsroom itself, with standard MCP OAuth
(authorization code with PKCE, as a public client). It does not read
`SPOTLIGHT_EDITORIAL_MCP_TOKEN`, and the agent never handles a token.

- **First run.** The command prints one line on stderr,
  `SPOTLIGHT_SIGN_IN_URL: <address>`, tries to open that address in the
  member's browser, and waits up to 5 minutes. The next line says whether a
  browser was opened. If one was, the member needs the address only if no
  sign-in page appeared: once the sign-in is done, the address no longer
  works. The agent passes the address to the member. The member signs in at the newsroom; the browser then
  returns to the command on `127.0.0.1`, port 47613 (47614 if that is
  busy), and the command goes on.
- **Later runs.** On macOS the command keeps the sign-in in the login
  keychain (item "Spotlight Editorial MCP") and renews it by itself, so
  later runs open no browser while the newsroom's sign-in lasts (up to
  8 hours at Field Press). Runs at the same time share it safely. On Linux
  and Windows the sign-in lasts for one run. The sign-in to a
  plain-http (development) Editorial MCP is never kept, so it lasts one run.
- **During a run.** Access is renewed before it expires and once more if
  the newsroom refuses it, so a run does not stop when access expires. One
  call is still limited to 120 seconds.
- **When the newsroom no longer accepts the stored sign-in** (expired or
  revoked), the run asks for one browser sign-in again.
- **A denied sign-in.** The newsroom remembers a Deny for the browser. The
  next sign-in then fails with no page shown; clearing the newsroom site's
  cookies in that browser resets it.

The newsroom's server must publish OAuth protected-resource metadata for
the MCP and authorization-server metadata on the same origin, support PKCE
S256 and Client ID Metadata Documents, and keep its authorization and
token endpoints on that origin. The command checks each of these and stops
with exit code 5 if one fails.

### In a sandboxed shell

Some hosts run the agent's commands in a sandbox (Claude Code does). Three
things differ there:

- **The keychain can be read but not written.** The command then does not
  use the stored sign-in at all, so it cannot spoil it for runs outside the
  sandbox. It signs in once per run, keeps that sign-in in memory and says
  so. Running the command outside the sandbox avoids the repeated sign-in.
- **The network goes through a proxy.** `NODE_USE_ENV_PROXY=1` makes Node
  use it (Node 22.21 or later; it changes nothing in a shell without a
  proxy). The newsroom's host must also be on the sandbox's network
  allowlist. If the service cannot be reached, the command stops with exit
  code 5, sends nothing and says which of the two to change. A plain-http
  server on a loopback address (development) is never sent through a proxy:
  when Node is told to use the proxy variables and an http proxy is set,
  the command refuses to start unless every `NO_PROXY` variable that is set
  (`NO_PROXY` and `no_proxy`) names that host exactly, an IPv6 address in
  brackets (`[::1]`). Its sign-in is also never stored: it lasts one run.
- **No browser can be opened.** The sign-in address is always printed, so
  the member opens it themselves. If the review page cannot be opened after
  the batch is sent, the submission still completes, and the notice tells
  the member to open the newsroom's home page and open the case's review
  from the case list there. The review address itself is never printed.

A host that cannot run a command in the background shows the sign-in
address only when the command ends. There the sign-in works only if the
browser opens by itself; otherwise the member runs the command in their own
terminal.

### Sign-in limits

What this sign-in does not protect against:

- **The agent can read the stored sign-in.** The agent runs commands as the
  member, so it could read the keychain item on purpose. Spotlight keeps
  the sign-in out of the agent's way: it is never in the environment, in a
  command's arguments, in output or in the case. What the agent may run is
  the host's boundary, not Spotlight's.
- **A program that takes the sign-in port.** The port is fixed, so that the
  newsroom can skip its consent screen for a browser that approved
  Spotlight before. Another program on the computer that listens on port
  47613 (another user's process, a container, a sandboxed app), together
  with one click by the member on a crafted sign-in link in a mail, a chat
  or a document, could then obtain a sign-in as the member with no screen
  shown. A link on a web page does not work for this: the newsroom shows
  the consent screen for it. This is accepted for the prototype and is to
  be decided again before real newsroom material is handled.
- **The sign-in link is visible while a sign-in waits.** It appears in the
  agent's transcript and in the arguments of the command that opens the
  browser. It holds no secret. Someone on the same computer during those
  minutes, who has an account at the same newsroom, could complete the
  sign-in as themselves; the case would then be submitted under their
  account, inside the same newsroom.
- **What Spotlight relies on the newsroom's service for:** showing its
  consent screen to a request that comes from another site's page (tested
  in Field Press), replacing the stored sign-in each time it is renewed so
  that a copied one stops working, and running production on a host under
  a domain the newsroom controls.
- **The newsroom's host must be on a sandbox's network allowlist**, or the
  command cannot reach it from a sandboxed shell.

### Limits of this runtime

The investigation and the analyst's proposal run on the app's model, which
the newsroom does not operate. An agent with a shell can read what a shell
can read, so the sign-in and the review address are kept from the model by
convention there, not by construction (see "Sign-in limits"). The Pi
harness, where no model process has a shell or the token, is the runtime
for a case that needs those guarantees. The read tools (`search_knowledge`
and the others) are not wired into this runtime.

## What stays out of open-source Spotlight

- **Journalist input is not sent yet.** Open-source Spotlight registers a
  case's material (interviews, source emails, notes, documents) and takes
  passages and claims from it (`scripts/intake.py`), for the solo edition's
  wiki. In the newsroom edition that material stays in the case: the batch
  builder leaves it out until the newsroom's service accepts
  `journalist_inputs`. It never goes to a third-party model route.
- The review of a stored batch and its approval, the approval of a release,
  publication and corrections happen in the newsroom's own service and
  applications. Spotlight submits batches and stages releases for review;
  the newsroom decides.
