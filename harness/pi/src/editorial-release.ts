// Publication review for a newsroom case: list the case's admitted roots
// (claims, events, story arcs), check a selection, and stage a release with
// the newsroom's start_publication_review, or recover the pending one. The
// journalist or an editor approves or rejects it on the newsroom's review
// page; nothing here decides a release. Each release is a complete snapshot:
// approving one replaces the case's public context, so records left out of
// it stop being public.
//
// The newsroom holds the release state; the case keeps one receipt per
// release (scripts/newsroom-package.py release), which nothing reads back.
// The review address is opened through `openReview` and never returned,
// stored or shown. newsroom-release.ts calls this; a Pi launcher tool can too.
//
// The newsroom's contract: start_publication_review takes exact admitted
// versions of roots and adds their current dependents itself. It keeps an
// event at version v only if a current claim-event membership cites exactly
// (event, v) and the claim version it cites is selected too. One release per
// case can be pending; a refusal stores nothing and has a category.
import { CaseRecordError, EditorialError, EditorialRefused, EditorialSignInNotAccepted, createIds, now, recordInCase } from './editorial.ts';
import type { EditorialClient, ReviewOpening, RunPackage } from './editorial.ts';

export type RootType = 'claim' | 'event' | 'story_arc';
const ROOT_COLLECTIONS: ReadonlyArray<[string, RootType]> = [['claims', 'claim'], ['events', 'event'], ['story_arcs', 'story_arc']];

// One exact record version, as the newsroom writes it.
export type ExactRef = { id: { type: string; uuid: string }; version: number };

export const SNAPSHOT_RULE =
	'Each release is a complete snapshot: once an editor approves it, it replaces the case\'s public context, and records left out of it stop being public.';
// The service lists the tools it has built (tools/list); this module calls no other.
const RELEASE_UNSUPPORTED = (tool: string) =>
	`the newsroom does not offer publication review yet (it lists no ${tool} tool), so nothing was staged. Run this again once the newsroom supports it`;
const OTHER_RELEASE_PENDING = (opened: boolean) =>
	`another release of this case is pending review, with other records than requested, so nothing was staged. ${
		opened ? 'Its review page was opened' : 'Its review page was not opened (see the notice)'
	}: an editor approves or rejects it there. Once it is decided, run this again.`;
const NOTHING_ADMITTED =
	'nothing of this case is admitted in the newsroom yet. The journalist approves the submitted batch on the newsroom\'s review page first; then run this again.';

// ── What the case holds on the newsroom ──────────────────────────────────────

// A current admitted root: the highest admitted version of its ID.
export type Root = { id: string; type: RootType; version: number; text: string };

// The current version of a claim-event membership: the exact versions it cites.
type Membership = { claim: ExactRef; event: ExactRef };

type Release = {
	id: string;
	status: string;
	digest: string;
	created_at?: string;
	refs: Array<{ ref: ExactRef; is_selected: boolean }>;
	warnings: unknown[];
	// For openReview only.
	review_url?: string;
};

type ReleaseInfo = { id: string; status: string; approved_at?: string; reason?: string };

type CaseState = {
	roots: Map<string, Root>;
	// Every record ID of the case, by type, for a clearer refusal.
	types: Map<string, string>;
	memberships: Membership[];
	infos: ReleaseInfo[];
};

const outsideContract = (what: string) => new EditorialError(`${what}: the Editorial MCP answered outside the contract`);
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isVersion = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function exactRef(value: unknown): ExactRef | undefined {
	if (!isObject(value) || !isObject(value.id) || typeof value.id.type !== 'string' || typeof value.id.uuid !== 'string' || !isVersion(value.version)) return undefined;
	return { id: { type: value.id.type, uuid: value.id.uuid.toLowerCase() }, version: value.version };
}

// One line a journalist recognises a root by.
function lineOf(type: RootType, record: Record<string, unknown>): string {
	const text = (value: unknown) => (typeof value === 'string' ? value : isObject(value) && typeof value.text === 'string' ? value.text : '');
	let line: string;
	if (type === 'claim') line = text(record.proposition);
	else if (type === 'story_arc') line = text(record.title);
	else {
		const actors = Array.isArray(record.actors) ? record.actors.map((actor) => (isObject(actor) ? text(actor.name) : '')).filter(Boolean).join(', ') : '';
		line = [actors && `${actors}:`, text(record.action), text(record.object)].filter(Boolean).join(' ');
	}
	line = line.replace(/\s+/g, ' ').trim();
	return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

// Each record ID at its highest version in a collection.
function latest(records: unknown, what: string): Map<string, Record<string, unknown>> {
	if (records === undefined) return new Map();
	if (!Array.isArray(records)) throw outsideContract(`get_case_knowledge ${what}`);
	const current = new Map<string, Record<string, unknown>>();
	for (const record of records) {
		if (!isObject(record) || typeof record.id !== 'string' || !isVersion(record.version)) throw outsideContract(`get_case_knowledge ${what}`);
		const id = record.id.toLowerCase();
		if ((current.get(id)?.version as number | undefined ?? 0) < record.version) current.set(id, record);
	}
	return current;
}

async function requireTools(client: EditorialClient, tools: string[], signal?: AbortSignal): Promise<void> {
	for (const tool of tools) if (!(await client.offers(tool, signal))) throw new EditorialError(RELEASE_UNSUPPORTED(tool));
}

async function readCase(client: EditorialClient, caseRef: string, signal?: AbortSignal): Promise<CaseState> {
	const knowledge = await client.call('get_case_knowledge', { case_id: caseRef }, signal);
	const records = knowledge.records as Record<string, unknown>;
	const roots = new Map<string, Root>();
	const types = new Map<string, string>();
	for (const [collection, records_] of Object.entries(records)) {
		if (!Array.isArray(records_)) continue;
		for (const record of records_) if (isObject(record) && typeof record.id === 'string') types.set(record.id.toLowerCase(), collection);
	}
	for (const [collection, type] of ROOT_COLLECTIONS) {
		for (const [id, record] of latest(records[collection], collection)) roots.set(id, { id, type, version: record.version as number, text: lineOf(type, record) });
	}
	const memberships: Membership[] = [];
	for (const record of latest(records.claim_event_memberships, 'claim_event_memberships').values()) {
		const claim = exactRef(record.claim_ref);
		const event = exactRef(record.event_ref);
		if (!claim || !event) throw outsideContract('get_case_knowledge claim_event_memberships');
		memberships.push({ claim, event });
	}
	return { roots, types, memberships, infos: await releaseInfos(client, caseRef, signal) };
}

// The case's releases, oldest first, as get_case_info lists them.
async function releaseInfos(client: EditorialClient, caseRef: string, signal?: AbortSignal): Promise<ReleaseInfo[]> {
	const info = await client.call('get_case_info', { case_id: caseRef }, signal);
	if (info.id !== caseRef) throw new EditorialError('get_case_info answered for another case');
	return ((info.release_infos as Array<Record<string, unknown>> | undefined) ?? []).map((entry) => {
		const decision = isObject(entry.decision) ? entry.decision : {};
		return {
			id: String(entry.id),
			status: String(entry.status),
			...(typeof entry.approved_at === 'string' ? { approved_at: entry.approved_at } : {}),
			...(typeof decision.reason === 'string' ? { reason: decision.reason } : {}),
		};
	});
}

const pendingOf = (infos: ReleaseInfo[]) => infos.find((info) => info.status === 'pending');
// The release an approval made the case's context last: the latest approved_at.
const lastApprovedOf = (infos: ReleaseInfo[]) =>
	infos.filter((info) => info.status === 'approved').sort((a, b) => Date.parse(a.approved_at ?? '') - Date.parse(b.approved_at ?? '')).at(-1);

async function getRelease(client: EditorialClient, caseRef: string, releaseId: string, signal?: AbortSignal): Promise<Release> {
	return releaseFrom(await client.call('get_release', { case_id: caseRef, release_id: releaseId }, signal), 'get_release', releaseId);
}

// The client checked the shape; this checks the refs and that it is the release asked for.
function releaseFrom(answer: Record<string, unknown>, tool: string, releaseId?: string): Release {
	const info = answer.release_info as Record<string, unknown>;
	const refs = (answer.refs as Array<Record<string, unknown>>).map((entry) => ({ ref: exactRef(entry.ref), is_selected: entry.is_selected === true }));
	if (refs.some((entry) => !entry.ref)) throw outsideContract(tool);
	if (releaseId !== undefined && String(info.id) !== releaseId) throw new EditorialError(`${tool} answered for another release`);
	if (!['pending', 'approved', 'rejected'].includes(String(info.status))) throw outsideContract(tool);
	return {
		id: String(info.id),
		status: String(info.status),
		digest: String(info.digest),
		...(typeof info.created_at === 'string' ? { created_at: info.created_at } : {}),
		refs: refs as Release['refs'],
		warnings: Array.isArray(answer.warnings) ? answer.warnings : [],
		...(typeof answer.review_url === 'string' ? { review_url: answer.review_url } : {}),
	};
}

const selectedOf = (release: Release) => release.refs.filter((entry) => entry.is_selected).map((entry) => entry.ref);

// The roots the latest approved release selected: what an approval of a new
// release would replace.
async function approvedRoots(client: EditorialClient, caseRef: string, infos: ReleaseInfo[], signal?: AbortSignal): Promise<ExactRef[]> {
	const approved = lastApprovedOf(infos);
	return approved ? selectedOf(await getRelease(client, caseRef, approved.id, signal)) : [];
}

// ── Selection ────────────────────────────────────────────────────────────────

export type Selection = { ids: string[] } | { all: true };

// An event the newsroom could not keep, and why:
// - 'add_claim': a current membership cites this event version and a current
//   claim version that is not selected; `claims` names them.
// - 'needs_membership': no current membership cites this event version
//   together with a current claim version, so only a new batch can fix it.
export type UnkeptEvent = { id: string; version: number; reason: 'add_claim' | 'needs_membership'; claims?: string[] };

function unkeptReason(event: UnkeptEvent): string {
	return event.reason === 'add_claim'
		? `event ${event.id}: the newsroom keeps an event only together with a claim it belongs to; add claim ${event.claims!.join(' or ')} to the selection, or leave the event out`
		: `event ${event.id}: no claim-event membership ties this version of the event to a current claim (the membership cites an older version of the event or of its claim), so the newsroom cannot keep it in a release. Leave it out; it needs a new admitted membership, from a new batch`;
}

// The request for a selection: each chosen ID pinned to its current version.
// --all drops the events the newsroom could not keep (`dropped`); --select
// refuses them, with unknown IDs and records that are not roots.
export function buildRequest(state: Pick<CaseState, 'roots' | 'types' | 'memberships'>, selection: Selection): { refs: ExactRef[]; dropped: UnkeptEvent[]; refusals: string[] } {
	const refusals: string[] = [];
	let chosen: Root[];
	if ('all' in selection) {
		chosen = [...state.roots.values()].sort((a, b) => ROOT_COLLECTIONS.findIndex(([, type]) => type === a.type) - ROOT_COLLECTIONS.findIndex(([, type]) => type === b.type) || a.id.localeCompare(b.id));
	} else {
		chosen = [];
		for (const id of new Set(selection.ids.map((each) => each.toLowerCase()))) {
			const root = state.roots.get(id);
			if (root) chosen.push(root);
			else if (state.types.has(id)) refusals.push(`${id}: it is one of the case's ${state.types.get(id)!.replace(/_/g, ' ')}, not a claim, event or story arc; a release selects only those, and the newsroom adds what they carry`);
			else refusals.push(`${id}: not an admitted record of this case; use an ID from --list`);
		}
	}
	const selected = new Map(chosen.map((root) => [root.id, root]));
	const at = (ref: ExactRef, versions: Map<string, Root>) => versions.get(ref.id.uuid)?.type === ref.id.type && versions.get(ref.id.uuid)?.version === ref.version;
	const unkept: UnkeptEvent[] = [];
	for (const root of chosen) {
		if (root.type !== 'event') continue;
		const citing = state.memberships.filter((membership) => membership.event.id.uuid === root.id && membership.event.version === root.version);
		if (citing.some((membership) => at(membership.claim, selected))) continue;
		const claims = [...new Set(citing.filter((membership) => at(membership.claim, state.roots)).map((membership) => membership.claim.id.uuid))];
		unkept.push(claims.length > 0 ? { id: root.id, version: root.version, reason: 'add_claim', claims } : { id: root.id, version: root.version, reason: 'needs_membership' });
	}
	const dropped = 'all' in selection ? unkept : [];
	if (!('all' in selection)) refusals.push(...unkept.map(unkeptReason));
	const kept = chosen.filter((root) => !dropped.some((event) => event.id === root.id));
	if (kept.length === 0 && refusals.length === 0) refusals.push('nothing is left to stage: the newsroom could keep none of the case\'s records in a release');
	return { refs: kept.map((root) => ({ id: { type: root.type, uuid: root.id }, version: root.version })), dropped, refusals };
}

// ── Outcomes ─────────────────────────────────────────────────────────────────

export type ListedRoot = Root & { in_last_approved: boolean };

export type ListOutcome = {
	state: 'listed';
	roots: ListedRoot[];
	latest_release?: { id: string; status: string; reason?: string };
	pending_release?: string;
	note: string;
};

type Opened = { review_opened: boolean; notice?: string };

export type StageOutcome =
	| ({
			state: 'staged' | 'already_pending';
			release_id: string;
			digest: string;
			counts: { selected: number; included: number };
			warnings: string[];
			dropped_events: UnkeptEvent[];
			// Roots of the latest approved release, by ID, that this one leaves out.
			left_out: Array<{ id: string; type: string }>;
			// already_pending: roots it selected at a version older than the current one.
			superseded?: Array<{ id: string; selected: number; current: number }>;
			receipt: string;
			note: string;
	  } & Opened)
	| ({ state: 'other_release_pending'; release_id: string; only_in_pending: string[]; only_in_request: string[]; reasons: string[] } & Opened)
	| { state: 'refused'; reasons: string[] };

export type ReleaseDeps = {
	client: EditorialClient;
	// The case's confirmed newsroom reference.
	caseRef: string;
	caseDir: string;
	runPackage: RunPackage;
	// Opens the newsroom's review page in the member's browser. The address is
	// the member's capability: never returned, stored or shown to a model.
	// 'refused': not on the newsroom's endpoints; 'failed': no browser.
	openReview(url: string): Promise<ReviewOpening>;
	signal?: AbortSignal;
};

export async function listRoots(deps: Pick<ReleaseDeps, 'client' | 'caseRef' | 'signal'>): Promise<ListOutcome> {
	const { client, caseRef, signal } = deps;
	await requireTools(client, ['get_case_knowledge', 'get_case_info', 'get_release'], signal);
	const state = await readCase(client, caseRef, signal);
	const inApproved = new Set((await approvedRoots(client, caseRef, state.infos, signal)).map((ref) => ref.id.uuid));
	const latestInfo = state.infos.at(-1);
	const pending = pendingOf(state.infos);
	const order = (root: Root) => ROOT_COLLECTIONS.findIndex(([, type]) => type === root.type);
	return {
		state: 'listed',
		roots: [...state.roots.values()].sort((a, b) => order(a) - order(b) || a.id.localeCompare(b.id)).map((root) => ({ ...root, in_last_approved: inApproved.has(root.id) })),
		...(latestInfo ? { latest_release: { id: latestInfo.id, status: latestInfo.status, ...(latestInfo.reason ? { reason: latestInfo.reason } : {}) } } : {}),
		...(pending ? { pending_release: pending.id } : {}),
		note: state.roots.size === 0 ? NOTHING_ADMITTED : SNAPSHOT_RULE,
	};
}

const REVIEW_ADDRESS_LOST = 'the newsroom returned no review address for this release. Open the publication review in the newsroom\'s own tool.';
const REVIEW_ADDRESS_REFUSED =
	'the newsroom returned a review address outside the newsroom\'s allowed endpoints, so Spotlight did not open it. Open the publication review in the newsroom\'s own tool.';
const REVIEW_PAGE_NOT_OPENED = (home: string) =>
	`the release is pending review, but its review page could not be opened in a browser from here. Open the newsroom's home page, ${home}, and open this case's publication review from there.`;

async function openPage(deps: ReleaseDeps, release: Release): Promise<Opened> {
	if (!release.review_url) return { review_opened: false, notice: REVIEW_ADDRESS_LOST };
	const opening = await deps.openReview(release.review_url);
	if (opening === 'opened') return { review_opened: true };
	return { review_opened: false, notice: opening === 'failed' ? REVIEW_PAGE_NOT_OPENED(`${deps.client.origin}/`) : REVIEW_ADDRESS_REFUSED };
}

// The case's receipt: what was sent and what the newsroom answered, without
// the release document, people's emails or the review address. Written once.
async function writeReceipt(deps: ReleaseDeps, release: Release): Promise<string> {
	const clean = (value: unknown) => deps.client.sanitize(value, release.review_url ? { address: release.review_url } : {});
	const receipt = {
		release_id: release.id,
		status: release.status,
		digest: release.digest,
		...(release.created_at ? { created_at: release.created_at } : {}),
		refs: clean(release.refs),
		warnings: clean(release.warnings),
		received_at: now(),
	};
	const answer = await recordInCase(deps.runPackage, ['release', deps.caseDir, '--release-id', release.id], receipt);
	if (typeof answer.receipt !== 'string') throw new CaseRecordError('the case did not record the release receipt');
	return answer.receipt;
}

function warningsOf(deps: ReleaseDeps, release: Release): string[] {
	return release.warnings
		.map((warning) => (isObject(warning) && typeof warning.message === 'string' ? warning.message : typeof warning === 'string' ? warning : JSON.stringify(warning)))
		.map((text) => String(deps.client.sanitize(text)).slice(0, 500))
		.slice(0, 200);
}

// The requested release is pending: report it, with the receipt.
async function pendingOutcome(deps: ReleaseDeps, state: CaseState, release: Release, kind: 'staged' | 'already_pending', dropped: UnkeptEvent[], approved: ExactRef[]): Promise<StageOutcome> {
	const selected = selectedOf(release);
	const ids = new Set(selected.map((ref) => ref.id.uuid));
	const leftOut = approved.filter((ref) => !ids.has(ref.id.uuid)).map((ref) => ({ id: ref.id.uuid, type: ref.id.type }));
	const superseded = selected
		.filter((ref) => (state.roots.get(ref.id.uuid)?.version ?? 0) > ref.version)
		.map((ref) => ({ id: ref.id.uuid, selected: ref.version, current: state.roots.get(ref.id.uuid)!.version }));
	const receipt = await writeReceipt(deps, release);
	return {
		state: kind,
		release_id: release.id,
		digest: release.digest,
		counts: { selected: selected.length, included: release.refs.length },
		warnings: warningsOf(deps, release),
		dropped_events: dropped,
		left_out: leftOut,
		...(kind === 'already_pending' && superseded.length > 0 ? { superseded } : {}),
		receipt,
		note: SNAPSHOT_RULE,
		...(await openPage(deps, release)),
	};
}

// A pending release is reopened, never replaced: compared with the request by
// record ID, it is the requested one or another.
async function reopen(deps: ReleaseDeps, state: CaseState, pendingId: string, requested: Set<string>, dropped: UnkeptEvent[], approved: ExactRef[]): Promise<StageOutcome> {
	const release = await getRelease(deps.client, deps.caseRef, pendingId, deps.signal);
	const pendingIds = new Set(selectedOf(release).map((ref) => ref.id.uuid));
	const onlyInPending = [...pendingIds].filter((id) => !requested.has(id)).sort();
	const onlyInRequest = [...requested].filter((id) => !pendingIds.has(id)).sort();
	if (onlyInPending.length === 0 && onlyInRequest.length === 0) return pendingOutcome(deps, state, release, 'already_pending', dropped, approved);
	const opened = await openPage(deps, release);
	return {
		state: 'other_release_pending',
		release_id: release.id,
		only_in_pending: onlyInPending,
		only_in_request: onlyInRequest,
		reasons: [OTHER_RELEASE_PENDING(opened.review_opened)],
		...opened,
	};
}

// A failure that may have come after the newsroom stored the release: the
// service failed, but not because Spotlight refused to send the request.
const mayBeStored = (error: unknown) => error instanceof EditorialError && !(error instanceof EditorialRefused) && !(error instanceof EditorialSignInNotAccepted);

// --select / --all.
export async function stageRelease(deps: ReleaseDeps, selection: Selection): Promise<StageOutcome> {
	const { client, caseRef, signal } = deps;
	await requireTools(client, ['get_case_knowledge', 'get_case_info', 'get_release', 'start_publication_review'], signal);
	const state = await readCase(client, caseRef, signal);
	if (state.roots.size === 0) return { state: 'refused', reasons: [NOTHING_ADMITTED] };
	const request = buildRequest(state, selection);
	// Read before anything is staged, so a staged release always gets its
	// receipt and its page.
	const approved = await approvedRoots(client, caseRef, state.infos, signal);
	// What the journalist asked for, by record ID: under --all, after dropping
	// the events the newsroom could not keep.
	const requested = new Set('all' in selection ? request.refs.map((ref) => ref.id.uuid) : selection.ids.map((id) => id.toLowerCase()));
	// A pending release comes before any refusal, so it is never hidden.
	const pending = pendingOf(state.infos);
	if (pending) return reopen(deps, state, pending.id, requested, request.dropped, approved);
	if (request.refusals.length > 0) return { state: 'refused', reasons: request.refusals };
	const [releaseId] = await createIds(client, 1, signal);
	let answer: Record<string, unknown> | undefined;
	let lost: unknown;
	try {
		answer = await client.call('start_publication_review', { request: { case_id: caseRef, release_id: releaseId, refs: request.refs } }, signal);
	} catch (error) {
		if (!mayBeStored(error)) throw error;
		lost = error;
	}
	if (answer?.rejected === true && answer.category !== 'conflict') return { state: 'refused', reasons: answer.errors as string[] };
	if (!answer || answer.rejected === true) {
		// A conflict or a lost answer: read once more, never stage again. A
		// pending release, this run's own included, is reopened.
		const again = pendingOf(await releaseInfos(client, caseRef, signal));
		if (again) return reopen(deps, state, again.id, requested, request.dropped, approved);
		if (lost) throw lost;
		return { state: 'refused', reasons: answer!.errors as string[] };
	}
	return pendingOutcome(deps, state, releaseFrom(answer, 'start_publication_review', releaseId), 'staged', request.dropped, approved);
}
