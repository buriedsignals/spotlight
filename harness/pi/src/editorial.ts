// The newsroom edition's Editorial MCP client. It gets the newsroom sign-in
// token from a TokenSource, per request. In the Pi harness only the launcher
// holds the token (StaticToken) and calls the Editorial MCP; pi processes
// reach it through the launcher (IPC), so no model process ever sees the
// token. Without the launcher, newsroom-submit.ts signs in itself
// (OAuthSession in editorial-auth.ts) and holds the tokens in its own process.
//
// Transport: MCP Streamable HTTP (one POST per JSON-RPC message, a JSON or
// SSE answer, an optional MCP-Session-Id). Every request carrying the token
// goes only to an origin in the launch contract's newsroom allowlist; a
// redirect is never followed. After an HTTP 401 the source may renew the token
// once; a token still rejected (or HTTP 403) is a plain stop with no fallback,
// and so is a service that cannot be used
// (unreachable, a redirect, an HTTP or protocol error, an unreadable answer):
// a newsroom case never goes on without the newsroom's knowledge and checks.
// The contract the newsroom's server implements is
// docs/newsroom-editorial-mcp.md.
//
// The launcher writes nothing into the case itself: scripts/newsroom-package.py
// records every answer under the case lock (RunPackage below).
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { HarnessConfig } from './config.ts';
import { Redactor } from './log.ts';

export const PROTOCOL_VERSION = '2025-11-25';
export const CASE_REFERENCE_FILE = 'data/editorial-case.json';
const RECEIPTS_DIR = 'receipts';

// The Editorial MCP's read tools, which agents call. Approval is not among
// the service's tools: no agent tool approves anything.
export const KNOWLEDGE_TOOLS = ['search_knowledge', 'get_record', 'traverse', 'coverage'] as const;
export type KnowledgeTool = (typeof KNOWLEDGE_TOOLS)[number];

export const SIGN_IN_AGAIN =
	'the newsroom sign-in is no longer valid (revoked or expired). Sign in again through the newsroom extension, then resume the case. Spotlight stopped; nothing was sent elsewhere.';

// HTTP 401 or 403 from the Editorial MCP: the token was revoked or expired.
export class EditorialCredentialError extends Error {
	constructor(message: string = SIGN_IN_AGAIN) {
		super(message);
	}
}
export const NEWSROOM_UNAVAILABLE =
	'the newsroom service could not be used, so Spotlight stopped rather than go on without the newsroom\'s knowledge and checks. Nothing more was sent. Resume the case when the service is back';

// The service cannot be used: unreachable, an HTTP or protocol error, an
// unreadable answer. It stops the harness, like a revoked sign-in.
export class EditorialError extends Error {}
// A request the harness would not send: off the allowlist, or a redirect.
export class EditorialRefused extends EditorialError {}
// HTTP 401 for a token the source had just renewed: signing in again would
// not help, so it is the service that cannot be used, not the sign-in.
export const SIGN_IN_NOT_ACCEPTED =
	'the newsroom does not accept Spotlight\'s sign-in: a token it had just issued was refused (a configuration or audience mismatch on the newsroom\'s side). Nothing more was sent';
export class EditorialSignInNotAccepted extends EditorialError {
	constructor() {
		super(SIGN_IN_NOT_ACCEPTED);
	}
}
// The tool itself answered with an error (isError): a normal outcome the
// model reads, such as an unknown record id. The service is working.
export class EditorialToolError extends Error {}

// The case could not record what the newsroom answered (a check, a
// submission): the case stops rather than go on without the record; a
// pending submission resumes at the next start.
export class CaseRecordError extends Error {}

export function stopsTheNewsroomCase(error: unknown): boolean {
	return error instanceof EditorialCredentialError || error instanceof EditorialError || error instanceof CaseRecordError;
}

export function isAllowedOrigin(origins: readonly string[], url: string): boolean {
	let origin: string;
	try {
		origin = new URL(url).origin;
	} catch {
		return false;
	}
	return origins.includes(origin);
}

// A request that would carry a newsroom token goes only to the newsroom's own
// endpoints (its model routes and its Editorial MCP).
export function assertNewsroomDestination(origins: readonly string[], url: string): void {
	if (!isAllowedOrigin(origins, url)) {
		let host = 'an invalid URL';
		try {
			host = new URL(url).host;
		} catch {
			// keep the placeholder
		}
		throw new EditorialRefused(`refused: ${host} is not one of the newsroom's allowed endpoints, and the request would carry the newsroom token`);
	}
}

type Fetch = typeof fetch;

// Where the client gets the access token, per request.
export interface TokenSource {
	// The current access token; a source that signs in or refreshes does so
	// first.
	token(signal?: AbortSignal): Promise<string>;
	// Called after an HTTP 401 for `sent`. `challenge` is the answer's
	// WWW-Authenticate header. A new token, or nothing when the source cannot
	// renew.
	renew(sent: string, challenge: string | undefined, signal?: AbortSignal): Promise<string | undefined>;
	// Every secret the source handles is added here; the client scrubs with it.
	readonly redactor: Redactor;
}

// One fixed token, as the launcher gets from its environment. It cannot renew.
export class StaticToken implements TokenSource {
	readonly redactor: Redactor;
	readonly #token: string;

	constructor(token: string, redactor: Redactor = new Redactor()) {
		this.#token = token;
		this.redactor = redactor;
		redactor.add(token);
	}

	async token(): Promise<string> {
		return this.#token;
	}

	async renew(): Promise<undefined> {
		return undefined;
	}
}

export type EditorialClientOptions = {
	url: string;
	// Shorthand for `tokenSource: new StaticToken(token)`. One of the two is given.
	token?: string;
	tokenSource?: TokenSource;
	origins: readonly string[];
	// Every other secret the launcher holds (route tokens, tool keys): scrubbed
	// from every answer, like the token.
	secrets?: Iterable<string | undefined>;
	timeoutMs?: number;
	fetchImpl?: Fetch;
};

type JsonRpcResponse = { jsonrpc: '2.0'; id?: string | number | null; result?: unknown; error?: { code: number; message: string } };

function parseEventStream(text: string, id: string): JsonRpcResponse | undefined {
	for (const block of text.split(/\r?\n\r?\n/)) {
		const data = block
			.split(/\r?\n/)
			.filter((line) => line.startsWith('data:'))
			.map((line) => line.slice(5).replace(/^ /, ''))
			.join('\n');
		if (!data) continue;
		let message: JsonRpcResponse;
		try {
			message = JSON.parse(data) as JsonRpcResponse;
		} catch {
			continue;
		}
		if (message && message.id === id) return message;
	}
	return undefined;
}

// The largest answer read, JSON or SSE; past it the read is cancelled.
const MAX_ANSWER_BYTES = 16 * 1024 * 1024;

async function readCapped(response: Response): Promise<string> {
	const reader = response.body?.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (let part = await reader?.read(); part && !part.done; part = await reader!.read()) {
		size += part.value.byteLength;
		if (size > MAX_ANSWER_BYTES) {
			await reader!.cancel();
			throw new EditorialError(`the Editorial MCP's answer is larger than ${MAX_ANSWER_BYTES} bytes`);
		}
		chunks.push(part.value);
	}
	return Buffer.concat(chunks).toString('utf8');
}

function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	return new Promise((done, fail) => {
		const abort = () => fail(signal.reason);
		if (signal.aborted) return abort();
		signal.addEventListener('abort', abort, { once: true });
		promise.then(done, fail).finally(() => signal.removeEventListener('abort', abort));
	});
}

export class EditorialClient {
	readonly #options: { url: string; origins: readonly string[]; timeoutMs: number; fetchImpl: Fetch };
	readonly #source: TokenSource;
	#session: string | undefined;
	#ready: Promise<void> | undefined;
	// Renewals in flight, by the token that was refused: concurrent requests
	// refused with one token share one renewal.
	readonly #renewing = new Map<string, Promise<string | undefined>>();

	constructor(options: EditorialClientOptions) {
		this.#options = { url: options.url, origins: options.origins, timeoutMs: options.timeoutMs ?? 120_000, fetchImpl: options.fetchImpl ?? fetch };
		this.#source = options.tokenSource ?? new StaticToken(options.token ?? '');
		for (const secret of options.secrets ?? []) this.#source.redactor.add(secret);
		assertNewsroomDestination(options.origins, options.url);
	}

	// No secret the holder of the token has appears in what this client
	// reports or returns, even when a server echoes it back: this is the one
	// scrub point for answers, errors and the receipts made from them. It reads
	// the source's live set, so a token obtained mid-run is covered too.
	// config.ts refuses short tokens.
	#clean(text: string): string {
		return this.#source.redactor.redact(text);
	}

	// The origin of the Editorial MCP, where the newsroom's home page lives.
	get origin(): string {
		return new URL(this.#options.url).origin;
	}

	// What the harness passes on from an answer (to a model, the case, a
	// receipt): no secret the launcher holds, in keys or values, and no review
	// capability: no review_url key and no address on a newsroom endpoint
	// (where review pages live), nor `address` itself. Other addresses, such
	// as a record's sources, stay. `keepReview` is only for the submit answer
	// and the batch status, whose review address the harness itself opens;
	// no model tool calls either.
	sanitize(value: unknown, options: { address?: string; keepReview?: boolean } = {}, depth = 0): unknown {
		if (depth > 64) throw new EditorialError('the Editorial MCP answered with a value nested more than 64 levels deep');
		if (typeof value === 'string') {
			const text = this.#clean(value);
			if (options.keepReview) return text;
			return (options.address ? text.split(options.address).join('[review page]') : text)
				// Absolute or protocol-relative (//host/...) addresses.
				.replace(/(?:\bhttps?:)?\/\/[^\s"'<>]+/gi, (found) =>
					(found.startsWith('//') ? [`https:${found}`, `http:${found}`] : [found]).some((address) => isAllowedOrigin(this.#options.origins, address)) ? '[address removed]' : found);
		}
		if (Array.isArray(value)) return value.map((item) => this.sanitize(item, options, depth + 1));
		if (value && typeof value === 'object') {
			return Object.fromEntries(
				Object.entries(value)
					.filter(([key]) => options.keepReview || key !== 'review_url')
					.map(([key, item]) => [this.sanitize(key, options) as string, this.sanitize(item, options, depth + 1)]),
			);
		}
		return value;
	}

	// Every error text the client reports passes the same sanitizer: it ends
	// up in logs, lane results and case files.
	#said(text: string): string {
		return this.sanitize(text) as string;
	}

	// A failed request or an unreadable answer stops the case; the caller's own
	// cancellation stays a cancellation and stops only that call.
	#unreachable(error: unknown, signal?: AbortSignal): unknown {
		if (signal?.aborted) return error;
		return new EditorialError(`the Editorial MCP could not be reached: ${this.#said((error as Error).message)}`);
	}

	#renew(refused: string, challenge: string | undefined, signal?: AbortSignal): Promise<string | undefined> {
		let renewal = this.#renewing.get(refused);
		if (!renewal) {
			renewal = this.#source.renew(refused, challenge, signal).finally(() => this.#renewing.delete(refused));
			this.#renewing.set(refused, renewal);
		}
		return untilAborted(renewal, signal);
	}

	// `renewed`: the token the source gave after an HTTP 401, for the one resend.
	async #post(message: Record<string, unknown>, signal?: AbortSignal, renewed?: string): Promise<{ status: number; body: string; type: string; session?: string; sent?: string }> {
		const { url, origins, timeoutMs, fetchImpl } = this.#options;
		assertNewsroomDestination(origins, url);
		// The request's own time starts once the token is in hand: a sign-in
		// the source needs first does not use it up.
		const token = renewed ?? (await this.#source.token(signal));
		const headers: Record<string, string> = {
			authorization: `Bearer ${token}`,
			accept: 'application/json, text/event-stream',
			'content-type': 'application/json',
			'mcp-protocol-version': PROTOCOL_VERSION,
		};
		const sent = this.#session;
		if (sent) headers['mcp-session-id'] = sent;
		const timeout = AbortSignal.timeout(timeoutMs);
		let response: Response;
		try {
			response = await fetchImpl(url, {
				method: 'POST',
				headers,
				body: JSON.stringify(message),
				redirect: 'manual',
				signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
			});
		} catch (error) {
			throw this.#unreachable(error, signal);
		}
		if (response.status >= 300 && response.status < 400) {
			throw new EditorialRefused('refused: the Editorial MCP answered with a redirect; Spotlight does not follow it with the newsroom token');
		}
		if (response.status === 401) {
			await response.body?.cancel().catch(() => undefined);
			if (renewed) throw new EditorialSignInNotAccepted();
			const next = await this.#renew(token, response.headers.get('www-authenticate') ?? undefined, signal);
			if (!next) throw new EditorialCredentialError();
			return this.#post(message, signal, next);
		}
		if (response.status === 403) throw new EditorialCredentialError();
		let body: string;
		try {
			body = await readCapped(response);
		} catch (error) {
			if (error instanceof EditorialError) throw error;
			throw this.#unreachable(error, signal);
		}
		return {
			status: response.status,
			body,
			type: response.headers.get('content-type') ?? '',
			session: response.headers.get('mcp-session-id') ?? undefined,
			sent,
		};
	}

	async #request(method: string, params: Record<string, unknown>, signal?: AbortSignal, retried = false): Promise<unknown> {
		const id = randomUUID();
		const answer = await this.#post({ jsonrpc: '2.0', id, method, params }, signal);
		// The server ended the session: start a new one, once. Concurrent
		// requests share one client, so only the first to see the old session
		// end clears it; all of them then wait on the same re-initialisation
		// and retry once.
		if (answer.status === 404 && answer.sent && !retried && method !== 'initialize') {
			if (this.#session === answer.sent) {
				this.#session = undefined;
				this.#ready = undefined;
			}
			await this.#initialize(signal);
			return this.#request(method, params, signal, true);
		}
		if (answer.status < 200 || answer.status >= 300) {
			throw new EditorialError(`the Editorial MCP answered HTTP ${answer.status}: ${this.#said(answer.body).slice(0, 500)}`);
		}
		if (method === 'initialize' && answer.session) this.#session = answer.session;
		let message: JsonRpcResponse | undefined;
		if (answer.type.includes('text/event-stream')) {
			message = parseEventStream(answer.body, id);
		} else {
			try {
				message = JSON.parse(answer.body) as JsonRpcResponse;
				// Another request's answer is no answer to this one.
				if (message?.id !== id) message = undefined;
			} catch {
				message = undefined;
			}
		}
		if (!message || message.jsonrpc !== '2.0' || (message.result === undefined && message.error === undefined)) {
			throw new EditorialError(`the Editorial MCP gave no readable answer to ${method}`);
		}
		if (message.error) throw new EditorialError(`the Editorial MCP refused ${method}: ${this.#said(String(message.error.message ?? message.error.code))}`);
		return message.result;
	}

	// The session is shared, so its (re-)initialisation runs under the
	// client's own timeout only; each caller's signal ends only its own wait.
	#initialize(signal?: AbortSignal): Promise<void> {
		this.#ready ??= (async () => {
			await this.#request('initialize', {
				protocolVersion: PROTOCOL_VERSION,
				capabilities: {},
				clientInfo: { name: 'spotlight-harness', version: '1' },
			});
			const sent = await this.#post({ jsonrpc: '2.0', method: 'notifications/initialized' });
			if (sent.status !== 202 && (sent.status < 200 || sent.status >= 300)) {
				throw new EditorialError(`the Editorial MCP refused the initialized notification (HTTP ${sent.status})`);
			}
		})().catch((error) => {
			this.#ready = undefined;
			throw error;
		});
		return untilAborted(this.#ready, signal);
	}

	// Opens the MCP session. The launcher does this at every start, so a
	// revoked or expired token stops a resumed case before any work.
	connect(signal?: AbortSignal): Promise<void> {
		return this.#initialize(signal);
	}

	// The tools the service lists. The harness calls no other: the service
	// builds its tools one at a time.
	#tools: Promise<Set<string>> | undefined;
	async offers(tool: string, signal?: AbortSignal): Promise<boolean> {
		await this.#initialize(signal);
		this.#tools ??= this.#request('tools/list', {}).then((result) => {
			const tools = (result as { tools?: unknown }).tools;
			if (!Array.isArray(tools)) throw new EditorialError('the Editorial MCP did not list its tools');
			return new Set(tools.map((entry) => String((entry as { name?: unknown })?.name ?? '')));
		}).catch((error) => {
			this.#tools = undefined;
			throw error;
		});
		return (await untilAborted(this.#tools, signal)).has(tool);
	}

	// One tools/call. The answer is the tool's structuredContent (or its text
	// content parsed as JSON) with the token scrubbed out; a tool error becomes
	// an EditorialToolError.
	async call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
		await this.#initialize(signal);
		const result = (await this.#request('tools/call', { name: tool, arguments: args }, signal)) as {
			content?: Array<{ type: string; text?: string }>;
			structuredContent?: unknown;
			isError?: boolean;
		};
		// The envelope is checked here, once: a malformed answer is the service
		// failing, which stops the case like any other.
		const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
		if (!isObject(result) || (result.isError !== undefined && typeof result.isError !== 'boolean') || (result.content !== undefined && !(Array.isArray(result.content) && result.content.every(isObject)))) {
			throw new EditorialError(`${tool}: the Editorial MCP returned a malformed result`);
		}
		const text = (result.content ?? []).filter((part) => part.type === 'text').map((part) => String(part.text ?? '')).join('\n');
		// Error text reaches the model: no address in it, since one may be a
		// review page's capability.
		if (result.isError && tool === 'start_case_review' && isObject(result.structuredContent) && Array.isArray(result.structuredContent.errors)) {
			// The service refused the batch and stored nothing; the reasons are the answer.
			return this.sanitize({ rejected: true, errors: result.structuredContent.errors.slice(0, 200).map(String) }) as Record<string, unknown>;
		}
		if (result.isError) {
			throw new EditorialToolError(`${tool}: ${this.#said(text || 'the Editorial MCP reported an error').replace(/(?:\bhttps?:)?\/\/\S+/gi, '[address removed]')}`);
		}
		// The two answers whose review address the harness opens itself.
		const carriesReview = tool === 'start_case_review' || tool === 'get_knowledge_batch_info';
		const answer = (value: Record<string, unknown>) => {
			const nonEmpty = (field: unknown) => typeof field === 'string' && field.length > 0;
			const uuidOf = (field: unknown) => typeof field === 'string' && SAFE_ID.test(field);
			const malformed =
				(tool === 'create_ids' && !(Array.isArray(value.result) && value.result.length > 0 && value.result.every(uuidOf))) ||
				((tool === 'register_case' || tool === 'get_case_info') && !uuidOf(value.id)) ||
				(carriesReview && value.rejected !== true && value.review_url !== undefined && !(typeof value.review_url === 'string' && /^https?:$/.test(URL.parse(value.review_url)?.protocol ?? ''))) ||
				(tool === 'get_knowledge_batch_info' && !(uuidOf(value.id) && nonEmpty(value.status))) ||
				(tool === 'start_case_review' && value.rejected !== true &&
					!(isObject(value.batch) && isObject(value.batch.batch_info) && uuidOf(value.batch.batch_info.id))) ||
				// Knowledge answers: the top-level shapes of schemas/editorial-mcp.
				(tool === 'search_knowledge' && !(Array.isArray(value.records) && value.records.every(isObject))) ||
				(tool === 'get_record' && !isObject(value.record)) ||
				(tool === 'traverse' && !(typeof value.root === 'string' && Array.isArray(value.nodes) && Array.isArray(value.edges))) ||
				(tool === 'coverage' && !(typeof value.record_id === 'string' && isObject(value.coverage)));
			if (malformed) throw new EditorialError(`${tool}: the Editorial MCP answered outside the contract`);
			return this.sanitize(value, { keepReview: carriesReview }) as Record<string, unknown>;
		};
		if (isObject(result.structuredContent)) {
			return answer(result.structuredContent);
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			// no structured result
		}
		if (isObject(parsed)) return answer(parsed);
		throw new EditorialError(`${tool}: the Editorial MCP returned no structured result`);
	}
}

export function editorialClient(config: HarnessConfig, env: Record<string, string | undefined>, secrets: Iterable<string>): EditorialClient | undefined {
	if (!config.editorial) return undefined;
	return new EditorialClient({
		url: config.editorial.url,
		token: (env[config.editorial.tokenEnv] ?? '').trim(),
		origins: config.newsroomOrigins,
		secrets,
	});
}

// ── Case files ───────────────────────────────────────────────────────────────
// The harness reads them here; scripts/newsroom-package.py alone writes them,
// under the case lock (case-files.ts keeps every model process off them).

// Only a missing file is absent; one that is a symlink, unreadable or not a
// JSON object stops the case rather than send or keep less than it holds.
function readCaseJson(caseDir: string, path: string): Record<string, unknown> | undefined {
	const target = resolve(caseDir, path);
	let value: unknown;
	try {
		if (lstatSync(target).isSymbolicLink()) throw new Error('it is a symlink');
		value = JSON.parse(readFileSync(target, 'utf8'));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw new CaseRecordError(`${path} cannot be read: ${(error as Error).message}`);
	}
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CaseRecordError(`${path} is not a JSON object`);
	return value as Record<string, unknown>;
}

const now = () => new Date().toISOString();
export const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

// scripts/newsroom-package.py, run with the harness's Python; `input` goes to
// its stdin as JSON.
export type RunPackage = (args: string[], input?: unknown) => Promise<{ code: number; stdout: string; stderr: string }>;

// One run of the package script. Every failure (a refusal, a crash, a
// timeout, an unreadable output) stops the case.
async function packageScript<T>(runPackage: RunPackage, args: string[], input: unknown, read: (stdout: string) => T, what: string): Promise<T> {
	try {
		const result = await runPackage(args, input);
		if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim().slice(-1500));
		return read(result.stdout);
	} catch (error) {
		throw new CaseRecordError(`${what}: ${(error as Error).message}`);
	}
}

function recordInCase(runPackage: RunPackage, args: string[], input?: unknown): Promise<Record<string, unknown>> {
	return packageScript(runPackage, args, input, (stdout) => JSON.parse(stdout) as Record<string, unknown>, 'the case could not record the newsroom\'s answer');
}

// ── Step 1: case start ───────────────────────────────────────────────────────

// `case_ref` is the case id the service issued (create_ids). `confirmed` is
// false between keeping the id and the service's answer to register_case.
export type CaseReference = { case_ref: string; title: string; editorial_origin: string; client_case_id: string; confirmed: boolean };

const SAFE_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const fileSafe = (id: string) => id.replace(/[^A-Za-z0-9._-]/g, '_');

// The service issues at most this many ids in one call.
const MOST_IDS_PER_CALL = 1000;

// `count` new ids from the service, for a case, a batch or records. The
// service does not reserve them: the case keeps each one before using it.
async function createIds(client: EditorialClient, count: number, signal?: AbortSignal): Promise<string[]> {
	const ids: string[] = [];
	while (ids.length < count) {
		const answer = await client.call('create_ids', { count: Math.min(count - ids.length, MOST_IDS_PER_CALL) }, signal);
		ids.push(...(answer.result as string[]));
	}
	return ids;
}

// A read the service answers with a tool error when it holds no such record.
async function held(client: EditorialClient, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
	try {
		return await client.call(tool, args, signal);
	} catch (error) {
		if (error instanceof EditorialToolError) return undefined;
		throw error;
	}
}

// Registers the case once. Every id is the service's: create_ids issues it,
// the case keeps it before register_case uses it, and a resumed case whose
// registration was never confirmed asks get_case_info first, because the
// service refuses an id it already holds. Owner and organization come from
// the sign-in, never from here.
export async function ensureCaseRegistered(
	client: EditorialClient,
	config: HarnessConfig,
	runPackage: RunPackage,
	signal?: AbortSignal,
): Promise<{ reference: CaseReference; registered: boolean }> {
	const editorial = config.editorial!;
	const origin = new URL(editorial.url).origin;
	const stored = readCaseJson(config.caseDir, CASE_REFERENCE_FILE);
	let reference: CaseReference;
	if (stored) {
		const complete = typeof stored.case_ref === 'string' && SAFE_ID.test(stored.case_ref) && typeof stored.client_case_id === 'string' && stored.client_case_id
			&& typeof stored.editorial_origin === 'string' && URL.parse(stored.editorial_origin)?.origin === stored.editorial_origin;
		if (!complete) throw new CaseRecordError(`${CASE_REFERENCE_FILE} is not a complete case reference (case_ref, editorial_origin, client_case_id)`);
		// The reference belongs to the endpoint that issued it: another endpoint
		// would register the case again and lose it.
		if (stored.editorial_origin !== origin) {
			throw new Error(`this case is registered with another newsroom endpoint (${String(stored.editorial_origin)}), so it was not started; start it with that endpoint`);
		}
		// A case folder copied or restored under another name carries the
		// other case's reference: refuse rather than review under it.
		if (stored.client_case_id !== config.caseId) {
			throw new Error(`this case folder holds the newsroom reference of another case (${String(stored.client_case_id)}), so it was not started; start it as a new case instead`);
		}
		reference = { ...(stored as unknown as CaseReference), confirmed: stored.confirmed === true };
		if (reference.confirmed) return { reference, registered: false };
	} else {
		const [caseRef] = await createIds(client, 1, signal);
		reference = { case_ref: caseRef, title: editorial.caseTitle, editorial_origin: origin, client_case_id: config.caseId, confirmed: false };
		await recordInCase(runPackage, ['register', config.caseDir], reference);
	}
	const known = stored ? await held(client, 'get_case_info', { case_id: reference.case_ref }, signal) : undefined;
	const answer = known ?? (await client.call('register_case', { case_id: reference.case_ref, case_name: reference.title }, signal));
	if (answer.id !== reference.case_ref) throw new EditorialError('the newsroom answered for another case than the one registered');
	reference = { ...reference, confirmed: true };
	await recordInCase(runPackage, ['register', config.caseDir], reference);
	return { reference, registered: !known };
}

// ── Step 2: Submit ───────────────────────────────────────────────────────────

export type SubmitDeps = {
	client: EditorialClient;
	// The reference ensureCaseRegistered validated at the start.
	caseRef: string;
	caseDir: string;
	runPackage: RunPackage;
	// Opens the newsroom's review page in the member's browser. The address
	// is the member's capability: it is never returned, stored or shown to a
	// model process. 'refused' (or false): not on the newsroom's endpoints.
	// 'failed': on them, but no browser could be started; the submission
	// completes and the member is pointed to the newsroom's home page. An
	// opener that rejects instead leaves the submission pending (the launcher).
	openReview(url: string): Promise<ReviewOpening | boolean>;
	signal?: AbortSignal;
};

export type ReviewOpening = 'opened' | 'refused' | 'failed';

export type SubmitOutcome =
	| { state: 'blocked'; errors: string[] }
	| { state: 'submitted'; batch_id: string; review_state: string; review_opened: boolean; notice?: string; receipts: string[] };

const REVIEW_ADDRESS_REFUSED =
	'the case was submitted, but the newsroom returned a review address outside the newsroom\'s allowed endpoints, so Spotlight did not open it. Open the review in the newsroom\'s own tool.';
const REVIEW_ADDRESS_LOST =
	'the newsroom returned no review address for this batch. Open the review in the newsroom\'s own tool.';

const REVIEW_PAGE_NOT_OPENED = (home: string) =>
	`the case was submitted, but the review page could not be opened in a browser from here. Open the newsroom's home page, ${home}, and open this case's review from the case list there.`;

// A submission a crash left between its recorded intent and its outcome.
export async function pendingSubmission(runPackage: RunPackage, caseDir: string): Promise<boolean> {
	return (await recordInCase(runPackage, ['pending', caseDir])).pending === true;
}

// Sends the approved batch with start_case_review (scripts/newsroom-package.py
// turns it into the service's input) and reads the batch's review status.
// The batch id and every record's id are the service's (create_ids), and the
// case keeps each record's id before the request is built, so a retry sends
// the same request. The service stores a batch id at most once, so the intent
// is recorded first, with that id, under the case lock and only once the
// member requested ingestion on the ingest page. A crash then leaves a
// pending submission: the next start asks the service whether it holds the
// batch and sends it only if not. A refused batch leaves the case at Ingest
// with the reasons recorded; otherwise the receipts and the completed ingest
// marker are recorded together, and the phase seals them.
export async function submitCase(deps: SubmitDeps): Promise<SubmitOutcome> {
	const { client, caseRef, caseDir, runPackage, signal } = deps;
	const pending = await recordInCase(runPackage, ['pending', caseDir]);
	const resumed = pending.pending === true;
	const batchId = resumed ? String(pending.batch_id) : (await createIds(client, 1, signal))[0];
	const keepRecordIds = async (ids: string[]) => Number((await recordInCase(runPackage, ['ids', caseDir], { ids })).missing);
	const missing = await keepRecordIds([]);
	if (missing > 0 && (await keepRecordIds(await createIds(client, missing, signal))) !== 0) {
		throw new CaseRecordError('the case could not keep a newsroom id for every record of the batch');
	}
	const scratch = mkdtempSync(join(tmpdir(), 'spotlight-batch-'));
	let build: { request: Record<string, unknown>; request_sha256: string };
	try {
		const out = join(scratch, 'request.json');
		build = await packageScript(runPackage, ['request', caseDir, '--case-id', caseRef, '--batch-id', batchId, '--out', out], undefined,
			() => JSON.parse(readFileSync(out, 'utf8')) as typeof build, 'the batch could not be prepared for the newsroom');
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	const key = build.request_sha256;
	await recordInCase(runPackage, ['begin', caseDir, '--package-sha256', key, '--batch-id', batchId]);
	const info = () => held(client, 'get_knowledge_batch_info', { batch_id: batchId }, signal);
	let stored = resumed ? await info() : undefined;
	let answer = stored ? undefined : await client.call('start_case_review', { request: build.request }, signal);
	if (answer?.rejected === true) {
		// A resumed batch id the service refuses may be one it already stored
		// while its status could not be read: ask again before calling it refused.
		stored = resumed ? await info() : undefined;
		if (!stored) {
			const errors = answer.errors as string[];
			await recordInCase(runPackage, ['blocked', caseDir, '--package-sha256', key], { errors });
			return { state: 'blocked', errors };
		}
		answer = undefined;
	}
	const status = stored ?? (await client.call('get_knowledge_batch_info', { batch_id: batchId }, signal));
	// The status must be this batch's before the submission is marked
	// complete; otherwise the intent stays pending.
	if (status.id !== batchId) throw new EditorialError('get_knowledge_batch_info answered for another batch');
	// The batch status carries the review address too, so a batch recovered
	// after a restart still opens its page.
	const reviewUrl = answer?.review_url ?? status.review_url;
	const address = typeof reviewUrl === 'string' ? reviewUrl : undefined;
	const reviewState = String(status.status);
	// The address is kept nowhere, so the page opens before the submission is
	// marked complete: if opening fails, the intent stays pending. An address
	// off the newsroom's endpoints is refused for good, so it completes
	// (pending would hold the case forever) and the member is told where the
	// review is. So does one whose opener reports that no browser could be
	// started ('failed'): the home page lists the case's review.
	const result = address ? await deps.openReview(address) : false;
	const opening: ReviewOpening = result === true ? 'opened' : result === false ? 'refused' : result;
	const opened = opening === 'opened';
	const notice = opened ? undefined : !address ? REVIEW_ADDRESS_LOST : opening === 'failed' ? REVIEW_PAGE_NOT_OPENED(`${client.origin}/`) : REVIEW_ADDRESS_REFUSED;
	const receipts: Record<string, unknown> = {
		[`submission-${fileSafe(batchId)}.json`]: {
			tool: 'start_case_review',
			received_at: now(),
			package_sha256: key,
			response: answer ? client.sanitize(answer, { address }) : { recovered: 'the service already held this batch when Spotlight restarted' },
			...(address && !opened
				? { review_address: opening === 'failed' ? 'not opened: no browser could be started from here' : 'refused: outside the newsroom\'s allowed endpoints, not opened' }
				: {}),
		},
		[`review-status-${fileSafe(batchId)}.json`]: { tool: 'get_knowledge_batch_info', received_at: now(), response: client.sanitize(status, { address }) },
	};
	await recordInCase(
		runPackage,
		['complete', caseDir, '--package-sha256', key, '--batch-id', batchId],
		{ receipts, review_state: reviewState },
	);
	return {
		state: 'submitted',
		batch_id: batchId,
		review_state: reviewState,
		review_opened: opened,
		...(notice ? { notice } : {}),
		receipts: Object.keys(receipts).map((name) => `${RECEIPTS_DIR}/${name}`).sort(),
	};
}
