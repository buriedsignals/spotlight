// Case Review amendments for a newsroom case: list the decision flags a
// newsroom reviewer handed back to the agent, and resolve the journalist's
// decisions on them with the newsroom's resolve_decision_flags. The
// journalist approves the batch on the newsroom's review page; nothing here
// approves anything.
//
// The newsroom holds the review; the case keeps one receipt per resolution
// (scripts/newsroom-package.py resolution), which nothing reads back. The
// case's own fact-check stays as the Investigation gate sealed it. The review
// address is opened through `openReview` and never returned, stored or shown.
// newsroom-resolve.ts calls this.
//
// The newsroom's contract (get_knowledge_batch_review,
// resolve_decision_flags): a flag is handed over when the journalist saved it
// as `amend` or `investigate_further` and approval_readiness lists it as
// unresolved. `amend` allows only accept_with_amendments; investigate further
// allows exclude, accept_with_reason and accept_with_amendments. Every
// resolution has a reason, and Field Press marks it as the agent's. The
// request applies all or nothing at an expected review revision; a refusal is
// plain error text with no category, and stores nothing.
//
// An amendment either revises an assessment pending in this batch (an
// `update` of its verdict, confidence, rationale or verification methods) or
// adds a new one, at version 1, on the flag's claim (an `add`, its ID from
// create_ids, its basis among the claim's own records in the batch). It never
// builds the next version of an admitted assessment: a case sends one batch,
// and its Case Review comes before anything of it is admitted. Flags, claims,
// assessments and basis records are named by the newsroom's IDs and exact
// refs, which this module resolves itself: the model gives only IDs from the
// list.
import { CaseRecordError, EditorialError, EditorialRefused, EditorialSignInNotAccepted, EditorialToolError, createIds, now, recordInCase } from './editorial.ts';
import type { EditorialClient, ReviewOpening, RunPackage } from './editorial.ts';

export type HandOver = 'amend' | 'investigate_further';
export type Action = 'exclude' | 'accept_with_reason' | 'accept_with_amendments';
const ACTIONS_OF: Record<HandOver, readonly Action[]> = {
	amend: ['accept_with_amendments'],
	investigate_further: ['exclude', 'accept_with_reason', 'accept_with_amendments'],
};

// What an update may change, with the newsroom's values.
export const VERDICTS = ['verified', 'unverified', 'disputed', 'false', 'not_checkable'] as const;
export const CONFIDENCES = ['high', 'medium', 'low'] as const;
export const VERIFICATION_METHODS = ['journalist_attested', 'document_authenticated', 'second_source', 're_fetched'] as const;
export type AssessmentFields = { verdict: string; confidence: string; rationale: string; verification_methods: string[] };
const FIELDS = ['verdict', 'confidence', 'rationale', 'verification_methods'] as const;
// Verdicts the newsroom accepts only with verification methods and a basis
// (Field Press's Assessment._strong_verdict_has_basis).
const STRONG_VERDICTS: readonly string[] = ['verified', 'disputed', 'false'];
// What an assessment's basis may be (Field Press's Assessment.basis_refs),
// by the batch's record list.
const BASIS_LISTS = { claim_source_expressions: 'claim_source_expression', source_positions: 'source_position', source_expressions: 'source_expression', evidence: 'evidence' } as const;

// One exact record version, as the newsroom writes it.
export type ExactRef = { id: { type: string; uuid: string }; version: number };

const RESOLVE_UNSUPPORTED = (tool: string) =>
	`the newsroom does not offer Case Review amendments yet (it lists no ${tool} tool), so nothing was sent. Run this again once the newsroom supports it`;
const NOT_REVISABLE = {
	several_claims: 'the flag concerns several claims, so it can be neither excluded nor resolved with amendments here',
	no_assessment: 'the claim has no assessment in this batch to revise; accept_with_amendments can add one (add_assessment)',
} as const;
const NOTHING_HERE = 'Spotlight cannot resolve this flag as the journalist handed it over; the journalist decides it on the review page.';
const BATCH_DECIDED = (status: string) =>
	`the batch is ${status}, so its review is closed and there is nothing to resolve.`;
const LIST_NOTE =
	'Go through the flags one at a time with the journalist. Each decision needs a reason the journalist confirms; the newsroom marks the agent as its author. Field Press keeps the amended assessments; the case\'s own fact-check.json stays as the Investigation gate sealed it.';
const CHECKS_RUNNING = 'The newsroom\'s decision checks are still running, so more flags may come.';
const CANNOT_REVIEW =
	'The newsroom says this account cannot change this batch\'s review, so it will refuse any decision sent from here. Tell the member before going through the flags: someone with edit access to the case in the newsroom must resolve them, or grant that access.';
export const STALE =
	'the review changed since it was listed (the journalist saved it, or an earlier run resolved flags), so nothing was applied. List the flags again and go through what is still handed over.';
const NOT_APPLIED =
	'the newsroom\'s answer was lost, and when the review was read again the decisions did not show as applied. List the flags again before deciding again.';
const MAY_BE_APPLIED =
	'the newsroom\'s answer was lost and the review could not be read again, so the decisions may have been applied; list the flags again before deciding again';
const REFUSAL_UNCHECKED =
	'the newsroom refused the request, and the review could not be read again to check whether the refusal came after it was stored, so the decisions may have been applied; list the flags again before deciding again';

// ── What the newsroom holds ──────────────────────────────────────────────────

type Flag = {
	id: string;
	code: string;
	reason: string;
	excerpts: Array<{ record: string; field: string; text: string }>;
	// The flag's claim: the single claim among its check's inputs.
	claim?: ExactRef;
};

type Disposition = { action: string; reason?: string; byAgent: boolean };

type Assessment = { ref: ExactRef; claim: ExactRef; fields: AssessmentFields; basis: ExactRef[] };

// A record of the batch an assessment may rest on, by refKey.
type BasisRecord = { ref: ExactRef; record: Record<string, unknown> };

export type BatchReview = {
	batchId: string;
	status: string;
	// 0 before the journalist first saved the review.
	revision: number;
	dispositions: Map<string, Disposition>;
	// null once the batch is decided.
	readiness: Record<string, unknown> | null;
	flags: Map<string, Flag>;
	claims: Map<string, Record<string, unknown>>;
	// The submitted assessments with the review's amendments in place.
	assessments: Assessment[];
	// The assessments amended in review, by refKey, and among them those added.
	amended: Set<string>;
	added: Set<string>;
	// The batch's records an assessment may rest on, by refKey.
	basis: Map<string, BasisRecord>;
	// The records the saved review leaves out of admission, by refKey.
	excluded: Set<string>;
	// Whether this account may save the review and resolve its flags
	// (`can_review`); the newsroom's refusal stays authoritative.
	canReview: boolean;
};

const outsideContract = (what: string) => new EditorialError(`${what}: the Editorial MCP answered outside the contract`);
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isVersion = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function exactRef(value: unknown): ExactRef | undefined {
	if (!isObject(value) || !isObject(value.id) || typeof value.id.type !== 'string' || typeof value.id.uuid !== 'string' || !isVersion(value.version)) return undefined;
	return { id: { type: value.id.type, uuid: value.id.uuid.toLowerCase() }, version: value.version };
}
// A list the answer may leave out: absent is empty, anything but a list is
// the service answering outside the contract.
function listOf(value: unknown, what: string): unknown[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw outsideContract(what);
	return value;
}
export const refKey = (ref: ExactRef) => `${ref.id.type}:${ref.id.uuid}@${ref.version}`;
const recordRef = (type: string, record: Record<string, unknown>): ExactRef | undefined =>
	typeof record.id === 'string' && isVersion(record.version) ? { id: { type, uuid: record.id.toLowerCase() }, version: record.version } : undefined;

function assessmentOf(record: unknown): Assessment {
	const what = 'get_knowledge_batch_review assessments';
	if (!isObject(record)) throw outsideContract(what);
	const ref = recordRef('assessment', record);
	const claim = exactRef(record.claim_ref);
	const methods = record.verification_methods ?? [];
	const basis = listOf(record.basis_refs, what).map(exactRef);
	if (!ref || !claim || typeof record.verdict !== 'string' || typeof record.confidence !== 'string' || typeof record.rationale !== 'string' ||
		!(Array.isArray(methods) && methods.every((method) => typeof method === 'string')) || basis.some((each) => !each)) throw outsideContract(what);
	return { ref, claim, fields: { verdict: record.verdict, confidence: record.confidence, rationale: record.rationale, verification_methods: methods as string[] }, basis: basis as ExactRef[] };
}

// get_knowledge_batch_review, checked and indexed. The submitted assessments
// with the review's amended_assessments in place: one with a submitted
// assessment's ID and version replaces it, any other is added.
export async function readBatchReview(client: EditorialClient, batchId: string, signal?: AbortSignal): Promise<BatchReview> {
	const answer = await client.call('get_knowledge_batch_review', { batch_id: batchId }, signal);
	const what = 'get_knowledge_batch_review';
	const batch = answer.batch as Record<string, unknown>;
	const info = batch.batch_info;
	if (!isObject(info) || typeof info.id !== 'string' || typeof info.status !== 'string') throw outsideContract(what);
	if (info.id.toLowerCase() !== batchId.toLowerCase()) throw new EditorialError(`${what} answered for another batch`);
	const records = batch.records as Record<string, unknown>;
	const review = batch.review === null || batch.review === undefined ? undefined : batch.review;
	if (review !== undefined && !(isObject(review) && isVersion(review.revision) && isObject(review.disposition_by_flag_id))) throw outsideContract(what);
	const readiness = answer.approval_readiness;
	if (readiness !== null && !(isObject(readiness) && Array.isArray(readiness.unresolved_flag_ids))) throw outsideContract(what);
	if (answer.can_review !== undefined && typeof answer.can_review !== 'boolean') throw outsideContract(what);

	const dispositions = new Map<string, Disposition>();
	for (const [flagId, disposition] of Object.entries(review?.disposition_by_flag_id ?? {})) {
		if (!isObject(disposition) || typeof disposition.action !== 'string') throw outsideContract(what);
		dispositions.set(flagId.toLowerCase(), {
			action: disposition.action,
			...(typeof disposition.reason === 'string' && disposition.reason ? { reason: disposition.reason } : {}),
			byAgent: disposition.is_resolved_by_agent === true,
		});
	}

	// The flags: each completed check's result, with its single claim input.
	const flags = new Map<string, Flag>();
	for (const check of listOf(batch.decision_checks, `${what} decision_checks`)) {
		if (!isObject(check)) throw outsideContract(what);
		// A check still pending has no result yet.
		const result = check.result;
		if (result === null || result === undefined) continue;
		if (!isObject(result) || !Array.isArray(result.input_refs) || !Array.isArray(result.flags)) throw outsideContract(what);
		const inputs = result.input_refs.map(exactRef);
		if (inputs.some((ref) => !ref)) throw outsideContract(what);
		const claims = (inputs as ExactRef[]).filter((ref) => ref.id.type === 'claim');
		for (const flag of result.flags) {
			if (!isObject(flag) || typeof flag.id !== 'string' || typeof flag.code !== 'string' || typeof flag.reason !== 'string' || !Array.isArray(flag.excerpts)) throw outsideContract(what);
			flags.set(flag.id.toLowerCase(), {
				id: flag.id.toLowerCase(),
				code: flag.code,
				reason: flag.reason,
				excerpts: flag.excerpts.filter(isObject).map((excerpt) => ({
					record: exactRef(excerpt.ref)?.id.type ?? 'record',
					field: String(excerpt.field ?? ''),
					text: String(excerpt.text ?? ''),
				})),
				...(claims.length === 1 ? { claim: claims[0] } : {}),
			});
		}
	}

	const claims = new Map<string, Record<string, unknown>>();
	for (const claim of listOf(records.claims, `${what} claims`)) {
		const ref = isObject(claim) ? recordRef('claim', claim) : undefined;
		if (ref) claims.set(refKey(ref), claim as Record<string, unknown>);
	}
	const basis = new Map<string, BasisRecord>();
	for (const [list, type] of Object.entries(BASIS_LISTS)) {
		for (const record of listOf(records[list], `${what} ${list}`)) {
			const ref = isObject(record) ? recordRef(type, record) : undefined;
			if (!ref) throw outsideContract(`${what} ${list}`);
			basis.set(refKey(ref), { ref, record: record as Record<string, unknown> });
		}
	}
	const excluded = new Set<string>();
	for (const entry of listOf(review?.excluded_refs, `${what} excluded_refs`)) {
		const ref = isObject(entry) ? exactRef(entry.ref) : undefined;
		if (!ref) throw outsideContract(`${what} excluded_refs`);
		excluded.add(refKey(ref));
	}
	const submitted = listOf(records.assessments, `${what} assessments`).map(assessmentOf);
	const amendedList = listOf(review?.amended_assessments, `${what} amended_assessments`).map(assessmentOf);
	const amended = new Map(amendedList.map((assessment) => [refKey(assessment.ref), assessment]));
	const submittedKeys = new Set(submitted.map((assessment) => refKey(assessment.ref)));
	const assessments = [
		...submitted.map((assessment) => amended.get(refKey(assessment.ref)) ?? assessment),
		...amendedList.filter((assessment) => !submittedKeys.has(refKey(assessment.ref))),
	];
	return {
		batchId: info.id.toLowerCase(),
		status: info.status,
		revision: review ? (review.revision as number) : 0,
		dispositions,
		readiness: readiness as Record<string, unknown> | null,
		flags,
		claims,
		assessments,
		amended: new Set(amended.keys()),
		added: new Set(amendedList.filter((assessment) => !submittedKeys.has(refKey(assessment.ref))).map((assessment) => refKey(assessment.ref))),
		basis,
		excluded,
		canReview: answer.can_review !== false,
	};
}

// ── Handed-over flags ────────────────────────────────────────────────────────

// One of the claim's assessments in the batch, earlier amendments in place.
export type ListedAssessment = AssessmentFields & {
	// What a decision names to revise it, when the claim has several.
	assessment_id: string;
	amended_in_review: boolean;
	// Added in review, by an earlier resolution.
	added_in_review: boolean;
};

// A record a new assessment of the claim may rest on.
export type BasisCandidate = { basis_id: string; type: string; label: string };

export type ListedFlag = {
	flag_id: string;
	disposition: HandOver;
	// The reviewer's note on Amend or Investigate further.
	journalist_note?: string;
	// What the disposition allows that Spotlight can send.
	actions: Action[];
	// What accept_with_amendments can do, when `actions` has it: revise one of
	// `assessments`, add an assessment of the claim, or both. When it cannot
	// revise, `revise_unavailable_reason` says why; `addable` may still be true.
	revisable: boolean;
	addable: boolean;
	revise_unavailable_reason?: string;
	code: string;
	reason: string;
	excerpts: Flag['excerpts'];
	claim?: string;
	assessments: ListedAssessment[];
	basis_candidates: BasisCandidate[];
	note?: string;
};

// A handed-over flag with what --send needs and the model never types: the
// claim's assessments, and its basis candidates by basis_id.
type HandedOver = { listed: ListedFlag; claim?: ExactRef; assessments: Assessment[]; basis: Map<string, ExactRef> };

const MOST_LABEL = 160;
const short = (text: string) => (text.length > MOST_LABEL ? `${text.slice(0, MOST_LABEL - 1)}…` : text);
const quoted = (text: unknown) => (typeof text === 'string' && text.trim() ? `"${short(text.trim().replace(/\s+/g, ' '))}"` : 'a passage');

// The batch's records a new assessment of `claim` may rest on: the claim's
// passage links and source positions (Field Press requires their claim to be
// the assessment's, version included), the passages they cite and the
// evidence those passages come from. Each by its own ID, labelled. A record
// the review excludes is left out, and so is what only it leads to.
function basisCandidates(state: BatchReview, claim: ExactRef): { listed: BasisCandidate[]; byId: Map<string, ExactRef> } {
	const listed: BasisCandidate[] = [];
	const byId = new Map<string, ExactRef>();
	const add = (ref: ExactRef, label: string) => {
		if (byId.has(ref.id.uuid)) return;
		byId.set(ref.id.uuid, ref);
		listed.push({ basis_id: ref.id.uuid, type: ref.id.type, label });
	};
	const of = (ref: ExactRef | undefined) => (ref && !state.excluded.has(refKey(ref)) ? state.basis.get(refKey(ref)) : undefined);
	const onClaim = (type: string) =>
		[...state.basis.values()].filter((each) => each.ref.id.type === type && !state.excluded.has(refKey(each.ref)) && exactRef(each.record.claim_ref) && refKey(exactRef(each.record.claim_ref)!) === refKey(claim));
	const passages: ExactRef[] = [];
	for (const link of onClaim('claim_source_expression')) {
		const passage = exactRef(link.record.source_expression_ref);
		if (passage) passages.push(passage);
		add(link.ref, `link (${typeof link.record.role === 'string' ? link.record.role : 'passage'}) to ${quoted(of(passage)?.record.text)}`);
	}
	for (const position of onClaim('source_position')) {
		const cited = (Array.isArray(position.record.source_expression_refs) ? position.record.source_expression_refs : []).map(exactRef).filter((ref): ref is ExactRef => !!ref);
		passages.push(...cited);
		const actor = isObject(position.record.actor) && typeof position.record.actor.label === 'string' ? position.record.actor.label : 'a source';
		add(position.ref, `position: ${short(actor)} ${typeof position.record.stance === 'string' ? position.record.stance : 'states'} it`);
	}
	const evidence: ExactRef[] = [];
	for (const ref of passages) {
		const passage = of(ref);
		if (!passage) continue;
		const origin = exactRef(passage.record.origin_ref);
		if (origin) evidence.push(origin);
		add(passage.ref, `passage ${quoted(passage.record.text)}${typeof passage.record.speaker === 'string' ? `, ${short(passage.record.speaker)}` : ''}`);
	}
	for (const ref of evidence) {
		const item = of({ id: { type: 'evidence', uuid: ref.id.uuid }, version: ref.version });
		if (!item) continue;
		const capture = isObject(item.record.capture) ? item.record.capture : {};
		const where = typeof capture.source_url === 'string' ? capture.source_url : typeof item.record.content_ref === 'string' ? item.record.content_ref : 'a captured source';
		add(item.ref, `evidence: ${short(where)}`);
	}
	return { listed, byId };
}

// The flags the journalist handed over and the agent has not resolved: a
// saved `amend` or `investigate_further` that readiness lists as unresolved.
// A decided batch hands nothing over.
export function handedOver(state: BatchReview): Map<string, HandedOver> {
	const unresolved = new Set(((state.readiness?.unresolved_flag_ids as unknown[] | undefined) ?? []).map((id) => String(id).toLowerCase()));
	const found = new Map<string, HandedOver>();
	for (const flagId of unresolved) {
		const disposition = state.dispositions.get(flagId);
		const flag = state.flags.get(flagId);
		if (!disposition || disposition.byAgent || !flag || !(disposition.action === 'amend' || disposition.action === 'investigate_further')) continue;
		const handOver = disposition.action as HandOver;
		const claim = flag.claim;
		const ofClaim = claim ? state.assessments.filter((assessment) => refKey(assessment.claim) === refKey(claim)) : [];
		const notRevisable = !claim ? NOT_REVISABLE.several_claims : ofClaim.length === 0 ? NOT_REVISABLE.no_assessment : undefined;
		// Exclude names the flag's claim, which must be one this batch submitted.
		const excludable = !!claim && state.claims.has(refKey(claim));
		// An amendment revises or adds an assessment of a single claim.
		const actions = ACTIONS_OF[handOver].filter((action) => (action === 'accept_with_amendments' ? !!claim : action === 'exclude' ? excludable : true));
		const proposition = claim ? state.claims.get(refKey(claim))?.proposition : undefined;
		const basis = claim ? basisCandidates(state, claim) : { listed: [], byId: new Map<string, ExactRef>() };
		found.set(flagId, {
			claim,
			assessments: ofClaim,
			basis: basis.byId,
			listed: {
				flag_id: flagId,
				disposition: handOver,
				...(disposition.reason ? { journalist_note: disposition.reason } : {}),
				actions,
				revisable: ofClaim.length > 0,
				addable: !!claim,
				...(notRevisable ? { revise_unavailable_reason: notRevisable } : {}),
				code: flag.code,
				reason: flag.reason,
				excerpts: flag.excerpts,
				...(typeof proposition === 'string' ? { claim: proposition } : {}),
				assessments: ofClaim.map((assessment) => ({
					assessment_id: assessment.ref.id.uuid,
					...assessment.fields,
					amended_in_review: state.amended.has(refKey(assessment.ref)),
					added_in_review: state.added.has(refKey(assessment.ref)),
				})),
				basis_candidates: basis.listed,
				...(actions.length === 0 ? { note: NOTHING_HERE } : {}),
			},
		});
	}
	return found;
}

// What the review's readiness says is left, for the journalist.
// `unresolved_flag_ids`: every flag still blocking approval, handed over or
// waiting for the journalist's own choice.
export type Readiness = { is_ready: boolean; unresolved_flag_ids: string[]; decision_checks_complete: boolean; has_records_to_admit: boolean; notices: string[] };

function readinessOf(client: EditorialClient, readiness: unknown): Readiness | undefined {
	if (!isObject(readiness)) return undefined;
	const unresolved = (Array.isArray(readiness.unresolved_flag_ids) ? readiness.unresolved_flag_ids : []).map((id) => String(id).toLowerCase()).slice(0, 1000);
	const complete = readiness.are_decision_checks_complete === true;
	const toAdmit = readiness.has_records_to_admit === true;
	return {
		is_ready: typeof readiness.is_ready === 'boolean' ? readiness.is_ready : complete && unresolved.length === 0 && toAdmit,
		unresolved_flag_ids: unresolved,
		decision_checks_complete: complete,
		has_records_to_admit: toAdmit,
		notices: (Array.isArray(readiness.notices) ? readiness.notices : [])
			.map((notice) => (isObject(notice) && typeof notice.message === 'string' ? notice.message : ''))
			.filter(Boolean)
			.map((text) => String(client.sanitize(text)).slice(0, 500))
			.slice(0, 50),
	};
}

export type ListOutcome = {
	state: 'listed';
	batch_status: string;
	review_revision: number;
	flags: ListedFlag[];
	// Flags the agent resolved that the journalist has not changed since.
	resolved_by_agent: Array<{ flag_id: string; action: string; reason?: string }>;
	readiness?: Readiness;
	web_research: boolean;
	// For the member: the account cannot change the review (`can_review`).
	notice?: string;
	note: string;
};

export type ResolveDeps = {
	client: EditorialClient;
	// The batch the case submitted.
	batchId: string;
	caseDir: string;
	runPackage: RunPackage;
	// Opens the newsroom's review page in the member's browser. The address is
	// the member's capability: never returned, stored or shown to a model.
	// 'refused': not on the newsroom's endpoints; 'failed': no browser.
	openReview(url: string): Promise<ReviewOpening>;
	signal?: AbortSignal;
};

async function requireTools(client: EditorialClient, tools: string[], signal?: AbortSignal): Promise<void> {
	for (const tool of tools) if (!(await client.offers(tool, signal))) throw new EditorialError(RESOLVE_UNSUPPORTED(tool));
}

// --list. `webResearch`: whether the case may research on the web (not
// sensitive, not protected); the caller decides.
export async function listFlags(deps: Pick<ResolveDeps, 'client' | 'batchId' | 'signal'>, webResearch: boolean): Promise<ListOutcome> {
	const { client, batchId, signal } = deps;
	await requireTools(client, ['get_knowledge_batch_review'], signal);
	const state = await readBatchReview(client, batchId, signal);
	const decided = state.readiness === null;
	const flags = [...handedOver(state).values()].map((each) => each.listed);
	const readiness = readinessOf(client, state.readiness);
	return {
		state: 'listed',
		batch_status: state.status,
		review_revision: state.revision,
		flags,
		resolved_by_agent: [...state.dispositions]
			.filter(([, disposition]) => disposition.byAgent)
			.map(([flagId, disposition]) => ({ flag_id: flagId, action: disposition.action, ...(disposition.reason ? { reason: disposition.reason } : {}) })),
		...(readiness ? { readiness } : {}),
		web_research: webResearch,
		...(!state.canReview && !decided ? { notice: CANNOT_REVIEW } : {}),
		note: decided ? BATCH_DECIDED(state.status) : [LIST_NOTE, ...(readiness && !readiness.decision_checks_complete ? [CHECKS_RUNNING] : [])].join(' '),
	};
}

// ── Decisions ────────────────────────────────────────────────────────────────

// A new assessment's content, as the decision gives it: basis records by
// basis_id from --list's basis_candidates.
export type AddFields = AssessmentFields & { basis_ids: string[] };

export type Decision = {
	flag_id: string;
	action: Action;
	reason: string;
	// Revise: the fields that change, and which of the claim's assessments.
	assessment?: Partial<AssessmentFields>;
	assessment_id?: string;
	// Add: a new assessment of the flag's claim; decisions that share an
	// `add_key` name one new assessment.
	add_assessment?: AddFields;
	add_key?: string;
};

// The decisions on stdin, and the model the new assessments are recorded
// under (`model`, required when a decision adds one).
export type Decisions = { decisions: Decision[]; model?: string };

// A decision the command will not send: usage, with nothing sent.
export class DecisionError extends Error {}

const MOST_DECISIONS = 500;
const ADD_KEY = /^[A-Za-z0-9._-]{1,80}$/;
const ENTRY_KEYS = ['flag_id', 'action', 'reason', 'assessment', 'assessment_id', 'add_assessment', 'add_key'];
const AMENDMENT_KEYS = ['assessment', 'assessment_id', 'add_assessment', 'add_key'] as const;

// --send's stdin: {"model"?, "decisions": [{flag_id, action, reason,
// assessment?, assessment_id?, add_assessment?, add_key?}]}. The shape only;
// parseDecisions knows nothing of the review.
export function parseDecisions(text: string): Decisions {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new DecisionError('the decisions on stdin are not JSON');
	}
	if (!isObject(value) || !Array.isArray(value.decisions) || Object.keys(value).some((key) => key !== 'decisions' && key !== 'model')) {
		throw new DecisionError('the decisions on stdin must be {"decisions": [...]}, with "model" when a decision adds an assessment');
	}
	if (value.decisions.length === 0) throw new DecisionError('there are no decisions to send');
	if (value.decisions.length > MOST_DECISIONS) throw new DecisionError(`at most ${MOST_DECISIONS} decisions are sent at once`);
	const errors: string[] = [];
	let model: string | undefined;
	if (value.model !== undefined) {
		if (typeof value.model === 'string' && value.model.trim() && value.model.length <= 200) model = value.model.trim();
		else errors.push('model must be your model\'s ID, as text');
	}
	const decisions: Decision[] = [];
	const seen = new Set<string>();
	value.decisions.forEach((entry, index) => {
		const at = isObject(entry) && typeof entry.flag_id === 'string' ? `flag ${entry.flag_id.slice(0, 80)}` : `decision ${index + 1}`;
		if (!isObject(entry)) return void errors.push(`${at}: not an object`);
		const unknown = Object.keys(entry).filter((key) => !ENTRY_KEYS.includes(key));
		if (unknown.length > 0) errors.push(`${at}: unknown ${unknown.slice(0, 5).join(', ')}`);
		if (typeof entry.flag_id !== 'string' || !UUID.test(entry.flag_id)) return void errors.push(`${at}: flag_id must be a flag ID from --list`);
		const flagId = entry.flag_id.toLowerCase();
		if (seen.has(flagId)) errors.push(`${at}: decided more than once`);
		seen.add(flagId);
		const action = entry.action;
		if (action !== 'exclude' && action !== 'accept_with_reason' && action !== 'accept_with_amendments') {
			return void errors.push(`${at}: action must be exclude, accept_with_reason or accept_with_amendments`);
		}
		const reason = typeof entry.reason === 'string' ? entry.reason.trim() : '';
		if (!reason) errors.push(`${at}: every decision needs a reason, which the journalist confirmed`);
		const given = AMENDMENT_KEYS.filter((key) => entry[key] !== undefined);
		if (given.length > 0 && action !== 'accept_with_amendments') {
			errors.push(`${at}: only accept_with_amendments revises or adds an assessment (${given.join(', ')})`);
			return void decisions.push({ flag_id: flagId, action, reason });
		}
		const adds = entry.add_assessment !== undefined || entry.add_key !== undefined;
		if (adds && (entry.assessment !== undefined || entry.assessment_id !== undefined)) {
			errors.push(`${at}: a decision either revises an assessment (assessment, assessment_id) or adds one (add_assessment, add_key), not both`);
		}
		const decision: Decision = { flag_id: flagId, action, reason };
		if (entry.assessment !== undefined) {
			const parsed = parseAssessment(entry.assessment);
			errors.push(...parsed.errors.map((error) => `${at}: ${error}`));
			if (Object.keys(parsed.fields).length > 0) decision.assessment = parsed.fields;
		}
		if (entry.assessment_id !== undefined) {
			if (typeof entry.assessment_id === 'string' && UUID.test(entry.assessment_id)) decision.assessment_id = entry.assessment_id.toLowerCase();
			else errors.push(`${at}: assessment_id must be an assessment_id from --list`);
		}
		if (entry.add_assessment !== undefined) {
			const parsed = parseAddition(entry.add_assessment);
			errors.push(...parsed.errors.map((error) => `${at}: ${error}`));
			if (parsed.fields) decision.add_assessment = parsed.fields;
		}
		if (entry.add_key !== undefined) {
			if (typeof entry.add_key === 'string' && ADD_KEY.test(entry.add_key)) decision.add_key = entry.add_key;
			else errors.push(`${at}: add_key must be a short label of letters, digits, '.', '_' or '-'`);
		}
		decisions.push(decision);
	});
	// One new assessment per add_key: given once, or the same each time.
	const byKey = new Map<string, Decision[]>();
	for (const decision of decisions) if (decision.add_key) byKey.set(decision.add_key, [...(byKey.get(decision.add_key) ?? []), decision]);
	for (const [key, sharing] of byKey) {
		const given = sharing.filter((decision) => decision.add_assessment);
		if (given.length === 0 && !errors.some((error) => sharing.some((decision) => error.startsWith(`flag ${decision.flag_id}`)))) {
			errors.push(`add_key ${key}: no decision with it gives add_assessment`);
		}
		if (given.some((decision) => !sameValue(decision.add_assessment, given[0].add_assessment))) {
			errors.push(`add_key ${key}: its decisions give different add_assessment; give it once, or the same each time`);
		}
	}
	if (!model && decisions.some((decision) => decision.add_assessment)) {
		errors.push('a decision adds an assessment, so the decisions need "model": your model\'s ID, which the newsroom records as the new assessment\'s provenance');
	}
	if (errors.length > 0) throw new DecisionError(errors.slice(0, 50).join('; '));
	return { decisions, ...(model ? { model } : {}) };
}

function parseAssessment(value: unknown): { fields: Partial<AssessmentFields>; errors: string[] } {
	if (!isObject(value)) return { fields: {}, errors: ['assessment must be an object of the fields that change'] };
	const errors: string[] = [];
	const fields: Partial<AssessmentFields> = {};
	for (const key of Object.keys(value)) if (!(FIELDS as readonly string[]).includes(key)) errors.push(`assessment.${key.slice(0, 40)}: not a field Spotlight revises (verdict, confidence, rationale, verification_methods)`);
	parseFields(value, 'assessment', fields, errors);
	return { fields, errors };
}

// A new assessment: verdict, confidence and rationale, and optionally its
// verification methods and basis.
function parseAddition(value: unknown): { fields?: AddFields; errors: string[] } {
	const what = 'add_assessment';
	if (!isObject(value)) return { errors: [`${what} must be an object with verdict, confidence, rationale, verification_methods and basis_ids`] };
	const errors: string[] = [];
	const fields: Partial<AssessmentFields> = {};
	for (const key of Object.keys(value)) if (![...FIELDS, 'basis_ids'].includes(key)) errors.push(`${what}.${key.slice(0, 40)}: not a field of a new assessment (verdict, confidence, rationale, verification_methods, basis_ids)`);
	parseFields(value, what, fields, errors);
	for (const field of ['verdict', 'confidence', 'rationale'] as const) if (value[field] === undefined) errors.push(`${what}.${field} is required`);
	const ids = value.basis_ids ?? [];
	if (!(Array.isArray(ids) && ids.every((id) => typeof id === 'string' && UUID.test(id)) && new Set(ids.map((id) => String(id).toLowerCase())).size === ids.length)) {
		errors.push(`${what}.basis_ids must be distinct basis_id values from --list's basis_candidates`);
	}
	if (errors.length > 0) return { errors };
	return {
		fields: { ...(fields as AssessmentFields), verification_methods: fields.verification_methods ?? [], basis_ids: (ids as string[]).map((id) => id.toLowerCase()) },
		errors,
	};
}

function parseFields(value: Record<string, unknown>, what: string, fields: Partial<AssessmentFields>, errors: string[]): void {
	const one = <T extends string>(key: 'verdict' | 'confidence', allowed: readonly T[]) => {
		if (value[key] === undefined) return;
		if (typeof value[key] === 'string' && (allowed as readonly string[]).includes(value[key] as string)) fields[key] = value[key] as string;
		else errors.push(`${what}.${key} must be one of ${allowed.join(', ')}`);
	};
	one('verdict', VERDICTS);
	one('confidence', CONFIDENCES);
	if (value.rationale !== undefined) {
		if (typeof value.rationale === 'string' && value.rationale.trim()) fields.rationale = value.rationale;
		else errors.push(`${what}.rationale must be text`);
	}
	if (value.verification_methods !== undefined) {
		const methods = value.verification_methods;
		if (Array.isArray(methods) && methods.every((method) => (VERIFICATION_METHODS as readonly string[]).includes(method)) && new Set(methods).size === methods.length) {
			fields.verification_methods = methods as string[];
		} else errors.push(`${what}.verification_methods must be distinct values among ${VERIFICATION_METHODS.join(', ')}`);
	}
}

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isStrong = (verdict: string) => STRONG_VERDICTS.includes(verdict);

type Update = { operation: 'update'; assessment_ref: ExactRef } & Partial<AssessmentFields>;
type NewAssessment = {
	id: string;
	version: 1;
	provenance: { method: 'agent_candidate'; model: string };
	claim_ref: ExactRef;
	basis_refs: ExactRef[];
} & AssessmentFields;
type Add = { operation: 'add'; assessment: NewAssessment };

export type Resolution = {
	resolution_by_flag_id: Record<string, { action: Action; reason: string; amended_assessment_refs?: ExactRef[] }>;
	assessment_changes: Array<Update | Add>;
};

// An assessment to add, before it has its ID: one per add_key (or per
// decision without one), named by every flag that shares it.
type PlannedAdd = { claim: ExactRef; fields?: AssessmentFields & { basis_refs: ExactRef[] }; flags: string[] };

// The request, against the review as read now, still without the new
// assessments' IDs (`withIds`).
export type Plan = { resolution_by_flag_id: Resolution['resolution_by_flag_id']; updates: Update[]; adds: PlannedAdd[] };

// Why a flag of a submitted batch is not handed over.
function notHandedOver(state: BatchReview, flagId: string): string {
	const flag = state.flags.get(flagId);
	const disposition = state.dispositions.get(flagId);
	if (!flag) return 'not a flag of this batch; use a flag ID from --list';
	if (disposition?.byAgent) return 'already resolved by the agent; the journalist hands it back on the review page';
	if (flag.claim && state.excluded.has(refKey(flag.claim))) return 'not handed over: the review excludes the flag\'s claim, so its choice is inactive until the journalist keeps the claim';
	if (!disposition) return 'not handed over: the journalist has not marked it Amend or Investigate further';
	if (disposition.action !== 'amend' && disposition.action !== 'investigate_further') return `not handed over: the journalist decided it (${disposition.action}) on the review page`;
	return 'not handed over: the newsroom no longer lists it as unresolved; list the flags again';
}

// The plan for the decisions, against the review as read now:
// - the batch must still be submitted;
// - each flag must be handed over, and its action one the list allows;
// - a revision names one of the flag's claim's assessments in this batch,
//   with earlier amendments in place: the only one, or `assessment_id`;
// - decisions on one assessment are one update, and two different values for
//   one field are refused, even when one of them is the current value;
// - a field equal to the assessment's content is not sent; an amendment that
//   changes nothing is sent with refs only, and only when the assessment was
//   amended in an earlier call;
// - an addition is a new assessment of the flag's claim; flags that share an
//   add_key share it, and must be on one claim; its basis is among the claim's
//   basis candidates;
// - a verified, disputed or false verdict needs verification methods and a
//   basis, as the newsroom requires: an update keeps the assessment's basis,
//   so one without a basis cannot be revised to such a verdict.
// Throws DecisionError with every reason.
export function buildResolution(state: BatchReview, decisions: Decision[]): Plan {
	if (state.readiness === null) throw new DecisionError(BATCH_DECIDED(state.status));
	const flags = handedOver(state);
	const errors: string[] = [];
	const resolution: Resolution['resolution_by_flag_id'] = {};
	// By refKey: the assessment and every value proposed for a field, with the
	// flag that first proposed it.
	const changes = new Map<string, { target: Assessment; proposed: Map<string, { value: unknown; by: string }>; flags: string[] }>();
	const adds = new Map<string, PlannedAdd>();
	for (const decision of decisions) {
		const at = `flag ${decision.flag_id}`;
		const flag = flags.get(decision.flag_id);
		if (!flag) {
			errors.push(`${at}: ${notHandedOver(state, decision.flag_id)}`);
			continue;
		}
		if (!flag.listed.actions.includes(decision.action)) {
			errors.push(
				flag.listed.actions.length === 0
					? `${at}: Spotlight cannot resolve it (${flag.listed.revise_unavailable_reason ?? 'not allowed'}); leave it to the journalist`
					: `${at}: ${decision.action} is not allowed here; it allows ${flag.listed.actions.join(', ')}`,
			);
			continue;
		}
		resolution[decision.flag_id] = { action: decision.action, reason: decision.reason };
		if (decision.action !== 'accept_with_amendments') continue;
		const claim = flag.claim!;

		if (decision.add_assessment || decision.add_key) {
			const key = decision.add_key ? `key:${decision.add_key}` : `flag:${decision.flag_id}`;
			const planned = adds.get(key) ?? { claim, flags: [] };
			adds.set(key, planned);
			if (refKey(planned.claim) !== refKey(claim)) {
				errors.push(`${at}: add_key ${decision.add_key} is shared with a flag on another claim; one assessment assesses one claim`);
				continue;
			}
			planned.flags.push(decision.flag_id);
			if (decision.add_assessment) {
				const { basis_ids, ...fields } = decision.add_assessment;
				const unknown = basis_ids.filter((id) => !flag.basis.has(id));
				if (unknown.length > 0) {
					errors.push(`${at}: basis_ids ${unknown.slice(0, 5).join(', ')} not among the flag's basis_candidates; use basis_id values from --list`);
					continue;
				}
				planned.fields = { ...fields, basis_refs: basis_ids.map((id) => flag.basis.get(id)!) };
			}
			continue;
		}

		// A revision: the only assessment of the claim, or the one named.
		let target: Assessment | undefined;
		if (decision.assessment_id) {
			target = flag.assessments.find((assessment) => assessment.ref.id.uuid === decision.assessment_id);
			if (!target) {
				errors.push(`${at}: assessment_id ${decision.assessment_id} is not an assessment of the flag's claim; use an assessment_id from --list`);
				continue;
			}
		} else if (flag.assessments.length === 1) {
			target = flag.assessments[0];
		} else {
			errors.push(
				flag.assessments.length === 0
					? `${at}: the claim has no assessment in this batch to revise; add one with add_assessment`
					: `${at}: the claim has ${flag.assessments.length} assessments in this batch; give the assessment_id of the one to revise`,
			);
			continue;
		}
		const key = refKey(target.ref);
		const change = changes.get(key) ?? { target, proposed: new Map<string, { value: unknown; by: string }>(), flags: [] };
		changes.set(key, change);
		change.flags.push(decision.flag_id);
		for (const field of FIELDS) {
			const value = decision.assessment?.[field];
			if (value === undefined) continue;
			const earlier = change.proposed.get(field);
			if (earlier && !sameValue(earlier.value, value)) {
				errors.push(`${at}: sets the assessment's ${field} differently from flag ${earlier.by}, on the same assessment; agree one value with the journalist`);
				continue;
			}
			if (!earlier) change.proposed.set(field, { value, by: decision.flag_id });
		}
		resolution[decision.flag_id].amended_assessment_refs = [target.ref];
	}
	const updates: Update[] = [];
	for (const [key, change] of changes) {
		const named = `flag ${change.flags.join(', flag ')}`;
		// Only what differs from the assessment's content is sent.
		const fields = Object.fromEntries([...change.proposed].filter(([field, { value }]) => !sameValue(value, change.target.fields[field as keyof AssessmentFields])).map(([field, { value }]) => [field, value]));
		if (Object.keys(fields).length > 0) {
			const after = { ...change.target.fields, ...fields } as AssessmentFields;
			if (isStrong(after.verdict) && !(after.verification_methods.length > 0 && change.target.basis.length > 0)) {
				errors.push(
					change.target.basis.length === 0
						? `${named}: a ${after.verdict} verdict needs a basis, and this assessment has none, which a revision cannot add; add a new assessment with basis_ids instead`
						: `${named}: a ${after.verdict} verdict needs verification_methods`,
				);
				continue;
			}
			updates.push({ operation: 'update', assessment_ref: change.target.ref, ...fields });
		} else if (!state.amended.has(key)) {
			errors.push(`${named}: accept_with_amendments changes nothing in the assessment, which was not amended earlier; give the fields that change, or choose another action`);
		}
	}
	for (const planned of adds.values()) {
		const named = `flag ${planned.flags.join(', flag ')}`;
		// The decision that gave add_assessment was refused above (parseDecisions
		// guarantees an add_key has one).
		if (!planned.fields) continue;
		if (isStrong(planned.fields.verdict) && !(planned.fields.verification_methods.length > 0 && planned.fields.basis_refs.length > 0)) {
			errors.push(`${named}: a ${planned.fields.verdict} verdict needs verification_methods and basis_ids from basis_candidates`);
		}
	}
	if (errors.length > 0) throw new DecisionError(errors.slice(0, 50).join('; '));
	return { resolution_by_flag_id: resolution, updates, adds: [...adds.values()] };
}

// The request, with an ID for each new assessment (create_ids) and the model
// it is recorded under. Each flag that shares it names it.
export function withIds(plan: Plan, ids: readonly string[], model: string): Resolution {
	const resolution = structuredClone(plan.resolution_by_flag_id);
	const added: Add[] = plan.adds.map((planned, index) => {
		const assessment: NewAssessment = {
			id: ids[index],
			version: 1,
			provenance: { method: 'agent_candidate', model },
			claim_ref: planned.claim,
			...planned.fields!,
		};
		for (const flagId of planned.flags) resolution[flagId].amended_assessment_refs = [{ id: { type: 'assessment', uuid: ids[index] }, version: 1 }];
		return { operation: 'add', assessment };
	});
	return { resolution_by_flag_id: resolution, assessment_changes: [...plan.updates, ...added] };
}

// ── Sending ──────────────────────────────────────────────────────────────────

// Once the newsroom applied the decisions the outcome is `resolved`, whatever
// happens after: a receipt the case could not record or a page that did not
// open is a `notice`, never a failure that reads as nothing applied.
export type ResolveOutcome =
	| {
			state: 'resolved';
			// The revision the decisions were stored at; when `recovered`, the
			// revision read afterwards, which may be later.
			review_revision: number;
			resolved: Array<{ flag_id: string; action: Action }>;
			assessments_revised: number;
			// The new assessments, each with the flags that name it.
			assessments_added: Array<{ assessment_id: string; flag_ids: string[] }>;
			readiness?: Readiness;
			// The answer was lost, or a refusal came after the review moved, and
			// the review read afterwards shows the decisions applied.
			recovered?: true;
			receipt_recorded: boolean;
			receipt?: string;
			review_opened: boolean;
			notice?: string;
			note: string;
	  }
	| { state: 'stale'; review_revision: number; reasons: string[] }
	// The newsroom refused the request, at the revision sent.
	| { state: 'refused'; review_revision: number; errors: string[] }
	| { state: 'not_applied'; review_revision: number; reasons: string[] };

const RESOLVED_NOTE =
	'The decisions are in the newsroom\'s review, marked as the agent\'s; never send them again. The journalist goes back to the review page and approves the batch there, not you. Give the member any notice. The case\'s own fact-check.json is unchanged.';
const REVIEW_ADDRESS_LOST = 'the newsroom returned no review address for this batch. Open the review in the newsroom\'s own tool.';
const REVIEW_ADDRESS_REFUSED =
	'the newsroom returned a review address outside the newsroom\'s allowed endpoints, so Spotlight did not open it. Open the review in the newsroom\'s own tool.';
const REVIEW_PAGE_NOT_OPENED = (home: string) =>
	`the decisions were applied, but the review page could not be opened in a browser from here. Open the newsroom's home page, ${home}, and open this case's review from there.`;
const RECEIPT_NOT_RECORDED = (why: string) =>
	`the decisions were applied in the newsroom, but the case could not record its receipt (${why}). Nothing needs to be sent again: the newsroom holds the decisions.`;

// The batch's review address, read before anything is sent and kept only in
// memory, so a resolution applied always gets its page.
async function reviewAddress(deps: ResolveDeps): Promise<string | undefined> {
	const info = await deps.client.call('get_knowledge_batch_info', { batch_id: deps.batchId }, deps.signal);
	if (String(info.id).toLowerCase() !== deps.batchId.toLowerCase()) throw new EditorialError('get_knowledge_batch_info answered for another batch');
	return typeof info.review_url === 'string' ? info.review_url : undefined;
}

async function openPage(deps: ResolveDeps, address: string | undefined): Promise<{ review_opened: boolean; notice?: string }> {
	if (!address) return { review_opened: false, notice: REVIEW_ADDRESS_LOST };
	let opening: ReviewOpening;
	try {
		opening = await deps.openReview(address);
	} catch {
		opening = 'failed';
	}
	if (opening === 'opened') return { review_opened: true };
	return { review_opened: false, notice: opening === 'failed' ? REVIEW_PAGE_NOT_OPENED(`${deps.client.origin}/`) : REVIEW_ADDRESS_REFUSED };
}

// The case's receipt: what was sent and what the newsroom answered. Written once per revision.
async function writeReceipt(deps: ResolveDeps, expected: number, revision: number, request: Resolution, readiness: unknown, recovered: boolean): Promise<string> {
	const receipt = {
		batch_id: deps.batchId,
		expected_revision: expected,
		review_revision: revision,
		resolution_by_flag_id: deps.client.sanitize(request.resolution_by_flag_id),
		assessment_changes: deps.client.sanitize(request.assessment_changes),
		approval_readiness: deps.client.sanitize(readiness ?? null),
		...(recovered ? { recovered: true } : {}),
		received_at: now(),
	};
	const answer = await recordInCase(deps.runPackage, ['resolution', deps.caseDir, '--batch-id', deps.batchId, '--revision', String(revision)], receipt);
	if (typeof answer.receipt !== 'string') throw new CaseRecordError('the case did not record the resolution receipt');
	return answer.receipt;
}

// The newsroom applied the decisions: record the receipt and open the page.
// Neither can turn the outcome into a failure.
async function resolvedOutcome(deps: ResolveDeps, address: string | undefined, expected: number, revision: number, request: Resolution, readiness: unknown, recovered: boolean): Promise<ResolveOutcome> {
	const notices: string[] = [];
	let receipt: string | undefined;
	try {
		receipt = await writeReceipt(deps, expected, revision, request, readiness, recovered);
	} catch (error) {
		notices.push(RECEIPT_NOT_RECORDED(String(deps.client.sanitize((error as Error).message)).slice(0, 500)));
	}
	const page = await openPage(deps, address);
	if (page.notice) notices.push(page.notice);
	const summary = readinessOf(deps.client, readiness);
	return {
		state: 'resolved',
		review_revision: revision,
		resolved: Object.entries(request.resolution_by_flag_id).map(([flagId, resolution]) => ({ flag_id: flagId, action: resolution.action })),
		assessments_revised: request.assessment_changes.filter((change) => change.operation === 'update').length,
		assessments_added: request.assessment_changes.flatMap((change) =>
			change.operation === 'add'
				? [{ assessment_id: change.assessment.id, flag_ids: Object.entries(request.resolution_by_flag_id).filter(([, each]) => each.amended_assessment_refs?.some((ref) => ref.id.uuid === change.assessment.id)).map(([flagId]) => flagId) }]
				: [],
		),
		...(summary ? { readiness: summary } : {}),
		...(recovered ? { recovered: true as const } : {}),
		receipt_recorded: receipt !== undefined,
		...(receipt ? { receipt } : {}),
		review_opened: page.review_opened,
		...(notices.length > 0 ? { notice: notices.map((text) => `${text[0].toUpperCase()}${text.slice(1)}`).join(' ') } : {}),
		note: RESOLVED_NOTE,
	};
}

// A failure that may have come after the newsroom stored the resolution: the
// service failed, but not because Spotlight refused to send the request.
const mayBeStored = (error: unknown) => error instanceof EditorialError && !(error instanceof EditorialRefused) && !(error instanceof EditorialSignInNotAccepted);

// Whether the review read again shows `request` applied; it applies all or
// nothing. A new assessment of the request showing among the review's
// additions proves it, whatever the journalist changed since: its ID was
// issued for this request alone. Otherwise (no add, or the added assessment
// dropped since), every flag sent must show the agent's resolution with the
// action sent.
function showsApplied(again: BatchReview, request: Resolution): boolean {
	const added = request.assessment_changes.flatMap((change) => (change.operation === 'add' ? [refKey({ id: { type: 'assessment', uuid: change.assessment.id }, version: 1 })] : []));
	if (added.some((key) => again.added.has(key))) return true;
	return Object.entries(request.resolution_by_flag_id).every(([flagId, resolution]) => {
		const disposition = again.dispositions.get(flagId);
		return disposition?.byAgent === true && disposition.action === resolution.action;
	});
}

// --send at `expected`, the revision --list printed. The review is read
// again first: a revision that moved is stale, and nothing is sent. One
// resolve_decision_flags call; it is never repeated. After a refusal the
// review is read again: a revision that moved may be this request's own,
// failing after it was stored, so it is resolved (`recovered`) when the
// review shows it applied, and stale otherwise; at the same revision the
// refusal's text is passed on as the newsroom wrote it. After a lost answer
// the review is read again, and the decisions are resolved (`recovered`)
// when it shows them applied, and not_applied otherwise. `model` comes with
// any decision that adds (parseDecisions).
export async function resolveFlags(deps: ResolveDeps, expected: number, decisions: Decision[], model?: string): Promise<ResolveOutcome> {
	const { client, batchId, signal } = deps;
	await requireTools(client, ['get_knowledge_batch_review', 'resolve_decision_flags', 'get_knowledge_batch_info'], signal);
	const state = await readBatchReview(client, batchId, signal);
	if (state.revision !== expected) return { state: 'stale', review_revision: state.revision, reasons: [STALE] };
	const plan = buildResolution(state, decisions);
	// Fresh IDs for this run's new assessments: an earlier run's were never
	// applied, or the review would have moved.
	let ids: string[] = [];
	if (plan.adds.length > 0) {
		await requireTools(client, ['create_ids'], signal);
		// Nothing is sent yet: a service that cannot issue the IDs stops the
		// case (exit 5) rather than reading as a refusal of the decisions.
		try {
			ids = await createIds(client, plan.adds.length, signal);
		} catch (error) {
			if (error instanceof EditorialToolError) throw new EditorialError(`create_ids: the newsroom issued no IDs for the new assessments, so nothing was sent (${String(client.sanitize(error.message)).slice(0, 500)})`);
			throw error;
		}
		if (ids.length !== plan.adds.length || ids.some((id) => !UUID.test(id))) throw outsideContract('create_ids');
	}
	const request = withIds(plan, ids.map((id) => id.toLowerCase()), model ?? '');
	const address = await reviewAddress(deps);
	let answer: Record<string, unknown> | undefined;
	try {
		answer = await client.call('resolve_decision_flags', { request: { batch_id: batchId, expected_revision: expected, ...request } }, signal);
	} catch (error) {
		// A lost answer: read the review again below, never send again.
		if (!mayBeStored(error)) throw error;
	}
	if (answer && answer.rejected !== true) return resolvedOutcome(deps, address, expected, answer.review_revision as number, request, answer.approval_readiness, false);
	// A re-read that fails cannot say nothing was applied: whatever it failed
	// with, the service could not be used (exit 5).
	const reread = async (why: string) => {
		try {
			return await readBatchReview(client, batchId, signal);
		} catch (error) {
			throw new EditorialError(`${why} (${String(client.sanitize((error as Error).message)).slice(0, 500)})`);
		}
	};
	if (answer) {
		const again = await reread(REFUSAL_UNCHECKED);
		if (again.revision === expected) return { state: 'refused', review_revision: again.revision, errors: answer.errors as string[] };
		if (showsApplied(again, request)) return resolvedOutcome(deps, address, expected, again.revision, request, again.readiness, true);
		return { state: 'stale', review_revision: again.revision, reasons: [STALE] };
	}
	const again = await reread(MAY_BE_APPLIED);
	if (!showsApplied(again, request)) return { state: 'not_applied', review_revision: again.revision, reasons: [NOT_APPLIED] };
	// The receipt is named after the revision read now, which may be later
	// than the one the decisions were stored at.
	return resolvedOutcome(deps, address, expected, again.revision, request, again.readiness, true);
}
