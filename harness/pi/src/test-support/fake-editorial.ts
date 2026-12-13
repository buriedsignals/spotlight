// A fake Editorial MCP for network-free tests: MCP Streamable HTTP on
// 127.0.0.1 (initialize, notifications/initialized, tools/call) with the
// tool shapes of docs/newsroom-editorial-mcp.md. It records every tool call
// and the Authorization header it came with. Each tool's answer is the test's
// handler, or the default below. Like the contract's server, it issues every
// id (create_ids), refuses a case id it already holds, answers an identical
// resend of a stored batch as it answered the first send and refuses the same
// batch id with other content, holds one batch per case for review at a time
// (decided by the test, `decideBatch`, as an editor would), lists its tools
// (tools/list), and answers 404 on a session it ended. It keeps the
// evidence files uploaded to each case (PUT <url>/cases/{case}/evidence-files/{sha256})
// and reports them through prepare_evidence_upload. For publication review it
// holds each case's admitted records (`admit`) and its releases: one pending
// per case, staged with start_publication_review under the newsroom's
// event-membership rule, and decided by the test (`decide`) as the review
// page would.
//
// With `oauth`, it is also its own authorization server, as Field Press is
// (a FastMCP OAuth proxy): protected-resource and authorization-server
// metadata, /mcp/authorize, /mcp/token with real refresh rotation, and an MCP
// that accepts only the access tokens it issued. Its metadata, its 401
// headers and its token errors are the answers recorded from a real Field
// Press server (fixtures/field-press-oauth.json), with the address replaced.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

// `httpStatus`: answer the call with that HTTP status; `unstructured`: a text
// result with no structuredContent; `rejected`: the service refused the batch
// (an error result whose structured content lists the reasons, with the
// refusal's `category` and, for batch_pending_review, `pending_batch_id`).
export type ToolAnswer = Record<string, unknown> | { isError: true; text: string } | { rejected: string[]; category?: string; pending_batch_id?: string } | { httpStatus: number } | { unstructured: string };
export type ToolHandler = (args: Record<string, unknown>, index: number) => ToolAnswer;

// How the fake answers /mcp/authorize: a redirect with a code, or with
// `access_denied`. A Deny the browser remembered ('silent-deny') looks the
// same on the wire: the denial arrives with no page shown.
export type FakeConsent = 'approve' | 'deny' | 'silent-deny';

export type FakeOAuthOptions = {
	clientId?: string;
	consent?: FakeConsent;
	// The access token's lifetime in seconds; null leaves `expires_in` out.
	expiresIn?: number | null;
	noRefreshToken?: boolean;
	tokenType?: string;
};

export type FakeOAuth = {
	clientId: string;
	issuer: string;
	resource: string;
	// Every secret issued: codes, access tokens, refresh tokens.
	secrets: string[];
	// Each token request's grant type, in order.
	grants: string[];
	// How many times /mcp/authorize was asked.
	authorizations: number;
	// From now on: the consent answer, the token lifetime, or a failing token
	// endpoint ('invalid_client' as recorded, 'unavailable' for HTTP 503).
	set(switches: { consent?: FakeConsent; expiresIn?: number | null; noRefreshToken?: boolean; tokenFailure?: 'invalid_client' | 'unavailable' | undefined }): void;
	// Server-side expiry: every access token issued so far is refused, while
	// the client still thinks it valid.
	expireAccessTokens(): void;
	// Every refresh token issued so far is dead (`invalid_grant`).
	revokeRefreshTokens(): void;
	// Refresh grants wait from now on, until the returned function is called.
	holdRefresh(): () => void;
	// Whether the service would still accept this refresh token.
	accepts(refreshToken: string): boolean;
	// Signs in out of band, as an earlier run would have: a refresh token.
	issueRefreshToken(): string;
};

export const FAKE_CLIENT_ID = 'https://newsroom.example/oauth/spotlight-harness.json';

// What a browser does with the sign-in address: follows /mcp/authorize to the
// loopback callback. Returns the callback's answer.
export async function followSignIn(address: string): Promise<{ status: number; text: string }> {
	const authorize = await fetch(address, { redirect: 'manual' });
	const location = authorize.headers.get('location');
	if (!location) throw new Error(`the fake authorization server refused the sign-in (HTTP ${authorize.status}): ${await authorize.text()}`);
	const callback = await fetch(location, { redirect: 'manual' });
	return { status: callback.status, text: await callback.text() };
}

// How the fake answers one evidence upload, instead of storing it: the
// contract's refusals (403 both codes, 404, 413, 422 both shapes, 503), a 400
// (the client disconnected) or a connection dropped mid-request.
export type UploadRefusal = 'not_a_member' | 'access_denied' | 'not_found' | 'too_large' | 'digest_mismatch' | 'bad_name' | 'unavailable' | 'disconnected' | 'dropped';
// A refusal, or any answer as {status, body}; undefined stores the upload.
export type UploadHandler = (upload: { caseId: string; sha256: string; fileName: string | null; size: number }, index: number) => UploadRefusal | { status: number; body: unknown } | undefined;

type Recorded = { status: number; headers: Record<string, string>; body: unknown };
const FIXTURE_SERVER = 'http://127.0.0.1:8000';

export type FakeEditorial = {
	url: string;
	token: string;
	// Set in OAuth mode.
	oauth?: FakeOAuth;
	// The review address the service answers with.
	reviewUrl: string;
	calls: Array<{ tool: string; args: Record<string, unknown>; authorization: string | undefined }>;
	// Every HTTP request (initialize and notifications included).
	requests: Array<{ method: string; authorization: string | undefined }>;
	callsOf(tool: string): Array<Record<string, unknown>>;
	// From now on the token is refused with HTTP 401.
	revoke(): void;
	// Ends every open MCP session: the next request on one gets HTTP 404.
	endSessions(): void;
	// The ids of the batches stored, one per stored batch.
	staged: string[];
	// Admits or rejects a submitted batch, as an editor on the review page would.
	decideBatch(batchId: string, decision: 'admitted' | 'rejected'): void;
	// Every evidence upload asked for, in order, refused or not.
	uploads: Array<{ caseId: string; sha256: string; fileName: string | null; size: number; status: number }>;
	// The most uploads the service was answering at once (see `uploadDelayMs`).
	readonly mostUploadsAtOnce: number;
	// The digests of the files each case holds.
	files: Map<string, Set<string>>;
	// Admits record versions to a case, as an approved batch would.
	admit(caseId: string, records: KnowledgeRecords): void;
	// The releases staged, by id.
	releases: Map<string, FakeRelease>;
	// Decides a pending release, as an editor on the review page would.
	decide(releaseId: string, decision: 'approved' | 'rejected', reason?: string): void;
	// The default answer to a tool call, for a handler that wraps it.
	serve(tool: string, args: Record<string, unknown>): ToolAnswer;
	close(): Promise<void>;
};

export const FAKE_REVIEW_URL = 'https://editorial.newsroom.example/cases/case/batches/batch/review';

// ── Publication review ──
// Admitted records in get_case_knowledge's shape, by collection (claims,
// events, story_arcs, claim_event_memberships, ...): every version admitted.
export type KnowledgeRecords = Record<string, Array<Record<string, unknown>>>;
export type FakeRef = { id: { type: string; uuid: string }; version: number };
export type FakeRelease = {
	id: string;
	caseId: string;
	status: 'pending' | 'approved' | 'rejected';
	refs: Array<{ ref: FakeRef; is_selected: boolean }>;
	digest: string;
	warnings: Array<Record<string, unknown>>;
	createdAt: string;
	approvedAt?: string;
	reason?: string;
};

const PROVENANCE = { method: 'agent_candidate', model: 'fake-model' };
export const ref = (type: string, uuid: string, version = 1): FakeRef => ({ id: { type, uuid }, version });
// Records as get_case_knowledge returns them.
export const fakeClaim = (id: string, version: number, proposition: string) =>
	({ id, version, provenance: PROVENANCE, proposition, language: 'en', statement: { subject: { text: 'Acme' }, predicate: 'paid' } });
export const fakeEvent = (id: string, version: number, action: string, actors = ['Acme']) =>
	({ id, version, provenance: PROVENANCE, language: 'en', actors: actors.map((name) => ({ name, role: 'agent' })), action });
export const fakeStoryArc = (id: string, version: number, title: string) => ({ id, version, provenance: PROVENANCE, language: 'en', title, description: `${title}, as reported.` });
export const fakeMembership = (id: string, version: number, claim: FakeRef, event: FakeRef) => ({ id, version, provenance: PROVENANCE, claim_ref: claim, event_ref: event });
export const fakeAssessment = (id: string, version: number, claim: FakeRef) => ({ id, version, provenance: PROVENANCE, claim_ref: claim, verdict: 'verified' });

// What the service holds: the cases registered, the batches stored (each
// one's case, request hash and status), the records admitted and the
// releases staged.
type Held = {
	cases: Map<string, string>;
	batches: Map<string, string>;
	requestHashes: Map<string, string>;
	batchStatuses: Map<string, 'submitted' | 'admitted' | 'rejected'>;
	issued: number;
	files: Map<string, Set<string>>;
	knowledge: Map<string, KnowledgeRecords>;
	releases: Map<string, FakeRelease>;
	clock: number;
};

const ROOTS: Record<string, string> = { claim: 'claims', event: 'events', story_arc: 'story_arcs' };
// Each record ID at its highest version.
const currentOf = (records: Array<Record<string, unknown>> = []) => {
	const current = new Map<string, Record<string, unknown>>();
	for (const record of records) if (((current.get(String(record.id))?.version as number) ?? 0) < (record.version as number)) current.set(String(record.id), record);
	return [...current.values()];
};
// The service's own hash of a submit request, which an identical resend matches.
const requestHash = (request: unknown) => createHash('sha256').update(JSON.stringify(request)).digest('hex');
const sameRef = (a: FakeRef, b: FakeRef) => a.id.type === b.id.type && a.id.uuid === b.id.uuid && a.version === b.version;

// start_publication_review's checks and inclusion, as the newsroom's
// releases/building.py: admitted roots, one version per record, each event
// with a current claim-event membership to a selected claim version; current
// memberships whose two records are selected come along.
function stageRelease(records: KnowledgeRecords, refs: FakeRef[]): { errors: string[]; included: FakeRef[]; warnings: Array<Record<string, unknown>> } {
	const errors: string[] = [];
	refs.forEach((selected, index) => {
		const collection = ROOTS[selected.id.type];
		if (!collection) errors.push(`refs[${index}]: ${selected.id.type} is not a selectable record type`);
		else if (!(records[collection] ?? []).some((record) => record.id === selected.id.uuid && record.version === selected.version)) {
			errors.push(`refs[${index}]: ${selected.id.type} ${selected.id.uuid} version ${selected.version} is not admitted in this case`);
		}
	});
	if (new Set(refs.map((each) => each.id.uuid)).size !== refs.length) errors.push('refs: one version per record');
	const memberships = currentOf(records.claim_event_memberships);
	const selectedOne = (candidate: unknown) => refs.some((each) => sameRef(each, candidate as FakeRef));
	refs.forEach((selected, index) => {
		if (selected.id.type !== 'event') return;
		const citing = memberships.filter((membership) => sameRef(membership.event_ref as FakeRef, selected));
		if (!citing.some((membership) => selectedOne(membership.claim_ref))) {
			errors.push(`refs[${index}]: event ${selected.id.uuid} version ${selected.version} needs a claim-event membership in the release`);
		}
	});
	const dependents = [...memberships, ...currentOf(records.event_story_arc_memberships)]
		.filter((record) => ['claim_ref', 'event_ref', 'story_arc_ref'].filter((key) => key in record).every((key) => selectedOne(record[key])))
		.map((record) => ref('claim_ref' in record ? 'claim_event_membership' : 'event_story_arc_membership', String(record.id), record.version as number));
	const warnings = refs.flatMap((selected) => {
		const latest = Math.max(...(records[ROOTS[selected.id.type]] ?? []).filter((record) => record.id === selected.id.uuid).map((record) => record.version as number));
		return latest > selected.version
			? [{ code: 'superseded_selection', selected_ref: selected, latest_ref: { ...selected, version: latest }, message: `${selected.id.type} ${selected.id.uuid} version ${selected.version} is not its latest admitted version ${latest}` }]
			: [];
	});
	return { errors, included: dependents, warnings };
}

function defaults(held: Held, reviewUrl: () => string, maxUploadBytes: number): Record<string, ToolHandler> {
	const missing = (what: string) => ({ isError: true as const, text: `no such ${what}` });
	const releaseInfo = (release: FakeRelease) => ({
		id: release.id,
		case_id: release.caseId,
		status: release.status,
		created_by: 'journalist@newsroom.example',
		created_at: release.createdAt,
		digest: release.digest,
		approved_at: release.approvedAt ?? null,
		predecessor_id: null,
		decision: release.status === 'pending' ? null : { decided_by: 'editor@newsroom.example', decided_at: release.approvedAt ?? release.createdAt, reason: release.reason ?? null },
	});
	const releaseAnswer = (release: FakeRelease) => ({ release_info: releaseInfo(release), refs: release.refs, document: { records: {} }, warnings: release.warnings, review_url: reviewUrl() });
	const caseInfo = (id: string) => ({
		id,
		name: held.cases.get(id),
		organization_id: '00000000-0000-4000-8000-0000000000aa',
		public_release_id: null,
		published_at: null,
		batch_infos: [],
		release_infos: [...held.releases.values()].filter((release) => release.caseId === id).map(releaseInfo),
	});
	// The decision checks run after the service answered (fieldpress-app #73):
	// a fresh batch's are still pending, a decided one's completed. Spotlight
	// reads neither field.
	const batchInfo = (id: string) => ({
		id,
		case_id: held.batches.get(id),
		status: held.batchStatuses.get(id) ?? 'submitted',
		created_by: 'journalist@newsroom.example',
		submitted_at: '2026-11-11T10:00:00Z',
		request_hash: held.requestHashes.get(id) ?? null,
		decision_check_summary: held.batchStatuses.has(id)
			? { status: 'completed', completed_count: 2, check_count: 2, attempt_count: 1, last_updated_at: '2026-11-11T10:05:00Z' }
			: { status: 'pending', completed_count: 0, check_count: 2, attempt_count: 0, last_updated_at: '2026-11-11T10:00:00Z' },
	});
	// The status read carries the review address too (fieldpress-app #42).
	const batchStatus = (id: string) => ({ ...batchInfo(id), review_url: reviewUrl() });
	return {
		create_ids: (args) => ({ result: Array.from({ length: Number(args.count) }, () => `00000000-0000-4000-8000-${String((held.issued += 1)).padStart(12, '0')}`) }),
		register_case: (args) => {
			const id = String(args.case_id);
			if (held.cases.has(id)) return { isError: true, text: `case ${id} is already registered` };
			held.cases.set(id, String(args.case_name));
			return caseInfo(id);
		},
		get_case_info: (args) => (held.cases.has(String(args.case_id)) ? caseInfo(String(args.case_id)) : missing('case')),
		start_case_review: (args) => {
			const request = args.request as { case_id: string; batch_id: string };
			const answer = () => ({
				batch_info: { ...batchInfo(request.batch_id), case_id: request.case_id, request_hash: requestHash(request) },
				review_url: reviewUrl(),
				warnings: [],
				integrity_status: 'passed',
				file_check_status: 'passed',
				time_order_check_status: 'not_implemented',
			});
			if (held.batches.has(request.batch_id)) {
				return held.requestHashes.get(request.batch_id) === requestHash(request)
					? answer()
					: { rejected: [`batch_id: batch ${request.batch_id} was already submitted with different content`], category: 'conflict' };
			}
			const pending = [...held.batches].find(([id, caseId]) => caseId === request.case_id && (held.batchStatuses.get(id) ?? 'submitted') === 'submitted')?.[0];
			if (pending) {
				return {
					rejected: [`case_id: knowledge batch ${pending} of this case, submitted 2026-11-11, is waiting for review; submit again once its review is finished`],
					category: 'batch_pending_review',
					pending_batch_id: pending,
				};
			}
			return answer();
		},
		// One entry per distinct digest, in the order first listed.
		prepare_evidence_upload: (args) => {
			const caseId = String(args.case_id);
			if (!held.cases.has(caseId)) return { isError: true, text: 'Case not found' };
			const digests = [...new Set((args.digests as string[]) ?? [])];
			return { file_checks: digests.map((sha256) => ({ sha256, is_present: held.files.get(caseId)?.has(sha256) ?? false })), max_upload_bytes: maxUploadBytes };
		},
		get_case_knowledge: (args) => (held.cases.has(String(args.case_id)) ? { records: held.knowledge.get(String(args.case_id)) ?? {}, superseded_references: [] } : missing('case')),
		start_publication_review: (args) => {
			const request = (args.request ?? {}) as { case_id?: string; release_id?: string; refs?: FakeRef[] };
			const caseId = String(request.case_id);
			const id = String(request.release_id);
			if (!held.cases.has(caseId)) return { rejected: [`case_id: no case ${caseId}`] };
			if (!Array.isArray(request.refs) || request.refs.length === 0) return { rejected: ['refs: at least one ref is required'] };
			if (held.releases.has(id)) return { rejected: [`release_id: release ${id} is already stored`], category: 'conflict' };
			if ([...held.releases.values()].some((release) => release.caseId === caseId && release.status === 'pending')) {
				return { rejected: [`case ${caseId} already has a pending release; it must be approved or rejected first`], category: 'conflict' };
			}
			const staged = stageRelease(held.knowledge.get(caseId) ?? {}, request.refs);
			if (staged.errors.length > 0) return { rejected: staged.errors };
			const refs = [...request.refs.map((selected) => ({ ref: selected, is_selected: true })), ...staged.included.map((included) => ({ ref: included, is_selected: false }))];
			const release: FakeRelease = {
				id,
				caseId,
				status: 'pending',
				refs,
				digest: createHash('sha256').update(JSON.stringify([caseId, refs])).digest('hex'),
				warnings: staged.warnings,
				createdAt: new Date(Date.UTC(2026, 11, 1, 0, (held.clock += 1))).toISOString(),
			};
			held.releases.set(id, release);
			return releaseAnswer(release);
		},
		get_release: (args) => {
			const release = held.releases.get(String(args.release_id));
			return release && release.caseId === String(args.case_id) ? releaseAnswer(release) : { isError: true, text: 'Release not found' };
		},
		get_knowledge_batch_info: (args) => (held.batches.has(String(args.batch_id)) ? batchStatus(String(args.batch_id)) : missing('batch')),
		search_knowledge: (args) => ({
			records: [{ record_id: 'claim:prior-1', kind: 'claim', title: 'Prior reporting on Acme', summary: `Approved record for "${String(args.query)}": Acme paid Doe in 2024.` }],
		}),
		get_record: (args) => ({ record: { record_id: args.record_id, kind: 'claim', proposition: 'Acme paid Doe.' } }),
		traverse: (args) => ({ root: args.record_id, nodes: [], edges: [] }),
		coverage: (args) => ({ record_id: args.record_id, coverage: { articles: [] } }),
	};
}

async function readBytes(request: IncomingMessage): Promise<Buffer> {
	const parts: Buffer[] = [];
	for await (const part of request) parts.push(part as Buffer);
	return Buffer.concat(parts);
}

async function readBody(request: IncomingMessage): Promise<string> {
	return (await readBytes(request)).toString('utf8');
}

const UPLOAD_PATH = /^\/mcp\/cases\/([^/]+)\/evidence-files\/([^/]+)$/;
const json = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) =>
	void response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
// The upload's refusals, as the contract lists them.
const REFUSALS: Record<Exclude<UploadRefusal, 'dropped'>, [number, unknown]> = {
	not_a_member: [403, { code: 'not_a_member', message: 'You are not a member of this newsroom.' }],
	access_denied: [403, { code: 'access_denied', message: 'You do not have access to this case.' }],
	not_found: [404, { code: 'not_found', message: 'Case not found.' }],
	too_large: [413, { code: 'upload_too_large', message: 'The upload is larger than 52428800 bytes.' }],
	digest_mismatch: [422, { code: 'digest_mismatch', message: 'The uploaded bytes do not match the digest.' }],
	bad_name: [422, { detail: [{ type: 'string_pattern_mismatch', loc: ['query', 'file_name'], msg: 'String should match pattern', input: 'x' }] }],
	unavailable: [503, { code: 'file_store_unavailable', message: 'The file store is unavailable.' }],
	disconnected: [400, { detail: 'the client disconnected' }],
};

export async function startFakeEditorial(
	// `unlisted`: tools the service does not offer (left out of tools/list).
	// `onCall`: runs before a tool call is answered.
	// `reviewOnOrigin`: the review address is on the service's own origin, as a
	// real newsroom's is (FAKE_REVIEW_URL is off it). `oauth`: see the top.
	// `upload`: answers an evidence upload with a refusal instead of storing it.
	// `maxUploadBytes`: the limit prepare_evidence_upload reports (50 MiB).
	// `cases`: case ids the service already holds, as registered by an earlier run.
	// `uploadDelayMs`: each upload is answered that long after its body arrived.
	options: { cases?: string[]; uploadDelayMs?: number; token?: string; handlers?: Record<string, ToolHandler>; sse?: boolean; redirectTo?: string; answerId?: string; unlisted?: string[]; reviewOnOrigin?: boolean; oauth?: FakeOAuthOptions; onCall?: (tool: string, index: number) => void; upload?: UploadHandler; maxUploadBytes?: number } = {},
): Promise<FakeEditorial> {
	const token = options.token ?? 'newsroom-editorial-token-123';
	const calls: FakeEditorial['calls'] = [];
	const staged: string[] = [];
	const requests: FakeEditorial['requests'] = [];
	let revoked = false;
	const counts = new Map<string, number>();
	let sessions = 0;
	const ended = new Set<string>();
	const held: Held = { cases: new Map((options.cases ?? []).map((id) => [id, id])), batches: new Map(), requestHashes: new Map(), batchStatuses: new Map(), issued: 0, files: new Map(), knowledge: new Map(), releases: new Map(), clock: 0 };
	const uploads: FakeEditorial['uploads'] = [];
	let uploading = 0;
	let mostUploadsAtOnce = 0;
	let origin = '';
	const reviewUrl = () => (options.reviewOnOrigin ? `${origin}/cases/case/batches/batch/review?cap=review-capability-secret` : FAKE_REVIEW_URL);
	const DEFAULTS = defaults(held, reviewUrl, options.maxUploadBytes ?? 50 * 1024 * 1024);
	// PUT <url>/cases/{case}/evidence-files/{sha256}?file_name=<name>.
	const answerUpload = async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
		const url = new URL(request.url ?? '/', origin);
		const path = request.method === 'PUT' ? UPLOAD_PATH.exec(url.pathname) : null;
		if (!path) return false;
		const authorization = request.headers.authorization;
		const bytes = await readBytes(request);
		requests.push({ method: 'PUT evidence-file', authorization });
		mostUploadsAtOnce = Math.max(mostUploadsAtOnce, (uploading += 1));
		try {
			if (options.uploadDelayMs) await new Promise((done) => setTimeout(done, options.uploadDelayMs));
			return await answerUploadNow(request, response, path, url, authorization, bytes);
		} finally {
			uploading -= 1;
		}
	};
	const answerUploadNow = async (request: IncomingMessage, response: ServerResponse, path: RegExpExecArray, url: URL, authorization: string | undefined, bytes: Buffer): Promise<boolean> => {
		const signedIn = oauth ? accessTokens.has(authorization?.replace(/^Bearer /, '') ?? '') : !revoked && authorization === `Bearer ${token}`;
		const [caseId, digest] = [decodeURIComponent(path[1]), decodeURIComponent(path[2])];
		const fileName = url.searchParams.get('file_name');
		const record = (status: number) => uploads.push({ caseId, sha256: digest, fileName, size: bytes.byteLength, status });
		if (!signedIn) {
			record(401);
			return json(response, 401, { code: 'not_authenticated', message: 'Sign in again.' }, { 'www-authenticate': 'Bearer error="invalid_token"' }), true;
		}
		const refusal = options.upload?.({ caseId, sha256: digest, fileName, size: bytes.byteLength }, uploads.length);
		if (refusal === 'dropped') {
			record(0);
			request.socket.destroy();
			return true;
		}
		if (typeof refusal === 'object') {
			record(refusal.status);
			return json(response, refusal.status, refusal.body), true;
		}
		if (refusal) {
			const [status, body] = REFUSALS[refusal];
			record(status);
			return json(response, status, body), true;
		}
		if (!held.cases.has(caseId)) return record(404), json(response, ...REFUSALS.not_found), true;
		if (createHash('sha256').update(bytes).digest('hex') !== digest) return record(422), json(response, ...REFUSALS.digest_mismatch), true;
		if (!held.files.has(caseId)) held.files.set(caseId, new Set());
		held.files.get(caseId)!.add(digest);
		record(204);
		response.writeHead(204).end();
		return true;
	};

	// ── OAuth mode ──
	const oauthOptions = options.oauth;
	const recorded = oauthOptions
		? (JSON.parse(readFileSync(new URL('./fixtures/field-press-oauth.json', import.meta.url), 'utf8')) as Record<string, Record<string, Recorded> & Recorded>)
		: undefined;
	// A recorded answer, with the recording server's address replaced by this one's.
	const replay = (response: ServerResponse, answer: Recorded) => {
		const here = (value: unknown) => JSON.parse(JSON.stringify(value ?? null).split(FIXTURE_SERVER).join(origin)) as unknown;
		const body = typeof answer.body === 'string' ? answer.body : JSON.stringify(here(answer.body));
		response.writeHead(answer.status, here(answer.headers) as Record<string, string>).end(body);
	};
	const switches = {
		consent: oauthOptions?.consent ?? ('approve' as FakeConsent),
		expiresIn: oauthOptions?.expiresIn === undefined ? 300 : oauthOptions.expiresIn,
		noRefreshToken: oauthOptions?.noRefreshToken ?? false,
		tokenFailure: undefined as 'invalid_client' | 'unavailable' | undefined,
	};
	const secrets: string[] = [];
	const grants: string[] = [];
	const codes = new Map<string, { challenge: string; redirectUri: string }>();
	const accessTokens = new Set<string>();
	const refreshTokens = new Set<string>();
	let held_refresh: Promise<void> | undefined;
	let serial = 0;
	const issue = (kind: string, into?: Set<string>) => {
		const value = `fake-${kind}-${(serial += 1)}.${randomBytes(18).toString('base64url')}`;
		secrets.push(value);
		into?.add(value);
		return value;
	};
	const oauth: FakeOAuth | undefined = oauthOptions && {
		clientId: oauthOptions.clientId ?? FAKE_CLIENT_ID,
		issuer: '',
		resource: '',
		secrets,
		grants,
		authorizations: 0,
		set: (next) => void Object.assign(switches, next),
		expireAccessTokens: () => accessTokens.clear(),
		revokeRefreshTokens: () => refreshTokens.clear(),
		holdRefresh: () => {
			let release: () => void = () => undefined;
			held_refresh = new Promise<void>((done) => (release = done));
			return () => {
				held_refresh = undefined;
				release();
			};
		},
		accepts: (refreshToken) => refreshTokens.has(refreshToken),
		issueRefreshToken: () => issue('refresh', refreshTokens),
	};
	// Answers an OAuth request; false when the request is the MCP's.
	const answerOAuth = async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
		if (!oauth || !recorded) return false;
		const url = new URL(request.url ?? '/', origin);
		const prm = recorded.protected_resource[url.pathname];
		if (prm) return replay(response, prm), true;
		const metadata = recorded.authorization_server[url.pathname];
		if (metadata) return replay(response, metadata), true;
		if (url.pathname === '/mcp/authorize') {
			oauth.authorizations += 1;
			const query = url.searchParams;
			const redirectUri = query.get('redirect_uri') ?? '';
			const sound =
				query.get('response_type') === 'code' && query.get('client_id') === oauth.clientId && /^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(redirectUri) &&
				query.get('code_challenge_method') === 'S256' && /^[A-Za-z0-9_-]{43}$/.test(query.get('code_challenge') ?? '') && query.get('resource') === oauth.resource && !!query.get('state');
			if (!sound) {
				response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_request', error_description: 'the fake refuses this authorization request' }));
				return true;
			}
			const back = new URL(redirectUri);
			if (switches.consent === 'approve') {
				const code = issue('code');
				codes.set(code, { challenge: query.get('code_challenge')!, redirectUri });
				back.searchParams.set('code', code);
			} else {
				back.searchParams.set('error', 'access_denied');
			}
			back.searchParams.set('state', query.get('state')!);
			back.searchParams.set('iss', oauth.issuer);
			response.writeHead(302, { location: back.href }).end();
			return true;
		}
		if (url.pathname === '/mcp/token') {
			const form = new URLSearchParams(await readBody(request));
			const grant = form.get('grant_type') ?? '';
			grants.push(grant);
			// The PKCE verifier is a secret of the run too.
			if (form.get('code_verifier')) secrets.push(form.get('code_verifier')!);
			if (grant === 'refresh_token' && held_refresh) await held_refresh;
			if (switches.tokenFailure === 'unavailable') {
				response.writeHead(503, { 'content-type': 'text/plain' }).end('the service is unavailable');
				return true;
			}
			if (switches.tokenFailure === 'invalid_client' || form.get('client_id') !== oauth.clientId) return replay(response, recorded.token_unknown_client), true;
			if (form.get('resource') !== oauth.resource) return replay(response, recorded.token_bad_code), true;
			if (grant === 'authorization_code') {
				const code = codes.get(form.get('code') ?? '');
				codes.delete(form.get('code') ?? '');
				const verified = code && code.redirectUri === form.get('redirect_uri') && createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') === code.challenge;
				if (!verified) return replay(response, recorded.token_bad_code), true;
			} else if (grant === 'refresh_token') {
				// Rotation: a refresh token serves once.
				if (!refreshTokens.delete(form.get('refresh_token') ?? '')) return replay(response, recorded.token_refresh_reused), true;
			} else {
				return replay(response, recorded.token_bad_code), true;
			}
			const tokens = {
				access_token: issue('access', accessTokens),
				token_type: oauthOptions?.tokenType ?? 'Bearer',
				...(switches.expiresIn === null ? {} : { expires_in: switches.expiresIn }),
				...(switches.noRefreshToken ? {} : { refresh_token: issue('refresh', refreshTokens) }),
				scope: 'openid profile email offline_access',
			};
			response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(tokens));
			return true;
		}
		return false;
	};

	const server: Server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
		if (await answerOAuth(request, response)) return;
		if (await answerUpload(request, response)) return;
		const raw = await readBody(request);
		const authorization = request.headers.authorization;
		if (oauth && recorded) {
			// As recorded: a GET is refused before the sign-in is looked at, and
			// a missing or unknown token gets the challenge.
			if (request.method !== 'POST') return void replay(response, recorded.mcp_without_token['GET /mcp/']);
			if (!authorization) {
				requests.push({ method: 'unauthenticated', authorization });
				return void replay(response, recorded.mcp_without_token['POST /mcp/']);
			}
			if (!accessTokens.has(authorization.replace(/^Bearer /, ''))) {
				requests.push({ method: 'refused', authorization });
				return void replay(response, recorded.mcp_with_bad_token);
			}
		}
		let message: { id?: string; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
		try {
			message = JSON.parse(raw);
		} catch {
			response.writeHead(400).end();
			return;
		}
		requests.push({ method: String(message.method), authorization });
		if (options.redirectTo) {
			response.writeHead(307, { location: options.redirectTo }).end();
			return;
		}
		if (revoked || (!oauth && authorization !== `Bearer ${token}`)) {
			response.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer error="invalid_token"' });
			response.end(JSON.stringify({ error: `token ${authorization ?? ''} is not valid` }));
			return;
		}
		const session = request.headers['mcp-session-id'];
		if (typeof session === 'string' && ended.has(session) && message.method !== 'initialize') {
			response.writeHead(404).end();
			return;
		}
		if (message.id === undefined) {
			response.writeHead(202).end();
			return;
		}
		let result: unknown;
		if (message.method === 'initialize') {
			result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fake-editorial', version: '1' } };
		} else if (message.method === 'tools/call') {
			const tool = String(message.params?.name);
			const args = message.params?.arguments ?? {};
			calls.push({ tool, args, authorization });
			const index = counts.get(tool) ?? 0;
			counts.set(tool, index + 1);
			options.onCall?.(tool, index);
			const handler = options.handlers?.[tool] ?? DEFAULTS[tool];
			let answer: ToolAnswer = handler ? handler(args, index) : { isError: true as const, text: `Unknown tool: '${tool}'` };
			// A batch the service accepted is stored under its id, whoever answered.
			const sent = tool === 'start_case_review' ? (args.request as { case_id?: string; batch_id?: string } | undefined) : undefined;
			// A stored batch, in either answer shape (fieldpress-app #73 flattened it).
			if (sent?.batch_id && ('batch_info' in answer || 'batch' in answer) && !held.batches.has(sent.batch_id)) {
				held.batches.set(sent.batch_id, String(sent.case_id));
				held.requestHashes.set(sent.batch_id, requestHash(sent));
				staged.push(sent.batch_id);
			}
			if ('httpStatus' in answer && typeof answer.httpStatus === 'number') {
				response.writeHead(answer.httpStatus, { 'content-type': 'text/plain' }).end('the service is unavailable');
				return;
			}
			if ('unstructured' in answer && typeof answer.unstructured === 'string') answer = { unstructured: answer.unstructured };
			const refusal = 'rejected' in answer && Array.isArray(answer.rejected)
				? {
					...(typeof answer.category === 'string' ? { category: answer.category } : tool === 'start_publication_review' ? { category: 'invalid' } : {}),
					...(typeof answer.pending_batch_id === 'string' ? { pending_batch_id: answer.pending_batch_id } : {}),
					errors: answer.rejected,
				}
				: undefined;
			result = refusal
				? { content: [{ type: 'text', text: JSON.stringify(refusal) }], structuredContent: refusal, isError: true }
				: 'isError' in answer && answer.isError === true
				? { content: [{ type: 'text', text: answer.text }], isError: true }
				: 'unstructured' in answer
					? { content: [{ type: 'text', text: answer.unstructured }] }
					: { content: [{ type: 'text', text: JSON.stringify(answer) }], structuredContent: answer };
		} else if (message.method === 'tools/list') {
			const names = [...new Set([...Object.keys(DEFAULTS), ...Object.keys(options.handlers ?? {})])].filter((name) => !options.unlisted?.includes(name));
			result = { tools: names.map((name) => ({ name, inputSchema: { type: 'object' } })) };
		} else {
			result = {};
		}
		// `answerId`: answer tool calls under another request's id.
		const body = JSON.stringify({ jsonrpc: '2.0', id: message.method === 'tools/call' && options.answerId ? options.answerId : message.id, result });
		const headers: Record<string, string> = message.method === 'initialize' ? { 'mcp-session-id': `fake-session-${(sessions += 1)}` } : {};
		if (options.sse) {
			response.writeHead(200, { ...headers, 'content-type': 'text/event-stream' });
			response.end(`id: 1\ndata:\n\nid: 2\ndata: ${body}\n\n`);
		} else {
			response.writeHead(200, { ...headers, 'content-type': 'application/json' });
			response.end(body);
		}
	});
	await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
	const { port } = server.address() as AddressInfo;
	origin = `http://127.0.0.1:${port}`;
	if (oauth) {
		oauth.issuer = `${origin}/`;
		oauth.resource = `${origin}/mcp/`;
	}
	return {
		url: `http://127.0.0.1:${port}/mcp`,
		token,
		oauth,
		get reviewUrl() {
			return reviewUrl();
		},
		calls,
		requests,
		callsOf: (tool) => calls.filter((call) => call.tool === tool).map((call) => call.args),
		revoke: () => {
			revoked = true;
		},
		endSessions: () => {
			for (let n = 1; n <= sessions; n += 1) ended.add(`fake-session-${n}`);
		},
		staged,
		decideBatch: (batchId, decision) => {
			if (held.batchStatuses.get(batchId) !== undefined || !held.batches.has(batchId)) throw new Error(`no submitted batch ${batchId}`);
			held.batchStatuses.set(batchId, decision);
		},
		uploads,
		get mostUploadsAtOnce() {
			return mostUploadsAtOnce;
		},
		files: held.files,
		admit: (caseId, records) => {
			const kept = held.knowledge.get(caseId) ?? {};
			for (const [collection, added] of Object.entries(records)) kept[collection] = [...(kept[collection] ?? []), ...added];
			held.knowledge.set(caseId, kept);
		},
		releases: held.releases,
		decide: (releaseId, decision, reason) => {
			const release = held.releases.get(releaseId);
			if (release?.status !== 'pending') throw new Error(`release ${releaseId} is not pending`);
			release.status = decision;
			if (decision === 'approved') release.approvedAt = new Date(Date.UTC(2026, 11, 2, 0, (held.clock += 1))).toISOString();
			else release.reason = reason;
		},
		serve: (tool, args) => DEFAULTS[tool](args, 0),
		close: () =>
			new Promise<void>((done) => {
				server.closeAllConnections();
				server.close(() => done());
			}),
	};
}
