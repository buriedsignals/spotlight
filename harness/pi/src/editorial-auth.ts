// The newsroom sign-in for a runtime without the Pi launcher: standard MCP
// OAuth against the Editorial MCP's own authorization server, with Node
// built-ins only, so newsroom-submit.ts needs no `npm install`.
//
// - Discovery from the MCP's 401 and its protected-resource metadata, with
//   the checks the MCP authorization spec and RFC 9728, 8414, 8707 and 9207
//   require.
// - Authorization code with PKCE (S256) as a public client whose ID is a
//   Client ID Metadata Document; the code arrives at a listener on 127.0.0.1.
// - The refresh token is kept in the macOS keychain (TokenStore), under a
//   lock, so one browser sign-in serves later runs. Where it cannot be kept
//   (a sandboxed shell, Linux, Windows) the run signs in into memory.
//
// Every secret (tokens, the code, the PKCE verifier) goes into the shared
// Redactor as soon as it exists, and no token-endpoint answer is ever quoted.
// Every request uses `redirect: 'manual'`, and the authorization and token
// endpoints must be on the MCP's origin, so a token never leaves it.
import { spawn as nodeSpawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { EditorialCredentialError, EditorialError, EditorialRefused } from './editorial.ts';
import type { TokenSource } from './editorial.ts';
import { Redactor } from './log.ts';

type Fetch = typeof fetch;
type Env = Record<string, string | undefined>;

export const SIGN_IN_PORTS: readonly number[] = [47613, 47614];
export const SIGN_IN_URL_PREFIX = 'SPOTLIGHT_SIGN_IN_URL: ';
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const OAUTH_REQUEST_TIMEOUT_MS = 30_000;
const MAX_DOCUMENT_BYTES = 1024 * 1024;

// A browser sign-in that did not happen: denied, timed out, no port. The run
// stops with exit code 4 and this message.
export class SignInError extends EditorialCredentialError {}
// The newsroom's sign-in is not what Spotlight expects (a discovery check).
export class SignInSetupError extends EditorialError {
	constructor(reason: string) {
		super(`the newsroom's sign-in is not set up as Spotlight expects (${reason}). Nothing was sent; tell the newsroom's administrator`);
	}
}
// A setting that must change before anything is sent (exit code 2).
export class SignInSettingError extends Error {}

const base64url = (bytes: Buffer) => bytes.toString('base64url');
const sha256Hex = (text: string) => createHash('sha256').update(text).digest('hex');

// ── Proxy ────────────────────────────────────────────────────────────────────

const proxyNamed = (env: Env, names: string[]) => names.some((name) => !!env[name]?.trim());

// NODE_USE_ENV_PROXY exists on Node 22.21 and later 22.x, and from 24 on; not on 23.
function supportsEnvProxy(version: string): boolean {
	const [major, minor] = version.split('.').map((part) => Number.parseInt(part, 10));
	return major === 22 ? minor >= 21 : major >= 24;
}

type ProxySwitches = { execArgv?: readonly string[] };

// Whether this shell asks Node's fetch to use the proxy variables: any
// non-empty NODE_USE_ENV_PROXY, or --use-env-proxy on the command line or in
// NODE_OPTIONS.
function envProxyRequested(env: Env, switches: ProxySwitches = {}): boolean {
	return (
		!!env.NODE_USE_ENV_PROXY ||
		(switches.execArgv ?? process.execArgv).some((arg) => arg === '--use-env-proxy' || arg.startsWith('--use-env-proxy=')) ||
		/(?:^|\s)--use-env-proxy(?:[=\s]|$)/.test(env.NODE_OPTIONS ?? '')
	);
}

// Whether one NO_PROXY value names this host as Node's fetch (undici) matches
// it: `*`, or the hostname as the URL carries it (an IPv6 address in
// brackets), with or without the port. A suffix or a range may match there
// too; here it counts as not covered, so the answer errs towards refusing.
function noProxyNames(value: string, url: URL): boolean {
	const host = url.hostname.toLowerCase();
	const port = url.port || (url.protocol === 'https:' ? '443' : '80');
	return value
		.split(/[,\s]+/)
		.map((entry) => entry.trim().toLowerCase())
		.some((entry) => entry === '*' || entry === host || entry === `${host}:${port}`);
}

// A plain-http Editorial MCP is a loopback development server. Its requests,
// which carry the token, must not go through a proxy: unlike https, nothing
// protects them there. Refused before anything is sent, unless the proxy
// cannot apply: Node reads the lower-case variable first and the upper-case
// one otherwise, so every NO_PROXY variable that is set, in either case, has
// to name the host.
export function refusePlainHttpThroughProxy(mcpUrl: string, env: Env, switches: ProxySwitches = {}): void {
	const url = new URL(mcpUrl);
	if (url.protocol !== 'http:' || !envProxyRequested(env, switches)) return;
	if (!proxyNamed(env, ['HTTP_PROXY', 'http_proxy'])) return;
	const exemptions = [env.NO_PROXY, env.no_proxy].filter((value): value is string => value !== undefined);
	if (exemptions.length > 0 && exemptions.every((value) => noProxyNames(value, url))) return;
	throw new SignInSettingError(
		`SPOTLIGHT_EDITORIAL_MCP_URL is plain http on ${url.hostname}, and this shell would send it through the proxy in HTTP_PROXY, sign-in included. Add ${url.hostname} to NO_PROXY (and to no_proxy, if that is set), or run without NODE_USE_ENV_PROXY. Nothing was sent.`,
	);
}

// The first request did not reach the service.
export function unreachableMessage(mcpUrl: string, env: Env, nodeVersion: string, switches: ProxySwitches = {}): string {
	const host = new URL(mcpUrl).host;
	if (!proxyNamed(env, ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'])) {
		return `the newsroom service (${host}) could not be reached. Nothing was sent. Try again shortly`;
	}
	if (!(envProxyRequested(env, switches) && supportsEnvProxy(nodeVersion))) {
		return `the newsroom service (${host}) could not be reached. This shell reaches the network through a proxy, and Node is not using it: run the command as the case status gives it (NODE_USE_ENV_PROXY=1 node harness/pi/src/newsroom-submit.ts {CASE_DIR}) on Node 22.21 or later, or run it outside the sandbox. Nothing was sent`;
	}
	return `the newsroom service (${host}) could not be reached through this shell's proxy. Allow ${host} in the sandbox's network settings, or run the command outside the sandbox. Nothing was sent`;
}

// ── Discovery ────────────────────────────────────────────────────────────────

export type Discovery = {
	// The PRM's `resource`, verbatim: the RFC 8707 `resource` parameter and
	// part of the store key.
	resource: string;
	// The authorization server as the PRM names it, verbatim; `issuer` and the
	// callback's `iss` are compared with it byte for byte.
	issuer: string;
	authorizationEndpoint: string;
	tokenEndpoint: string;
	scopes: string[] | undefined;
	// RFC 9207: the server says its callbacks carry `iss`.
	issRequired: boolean;
};

// The auth-params of a Bearer challenge (RFC 6750 §3, RFC 9728 §5.1).
export function parseChallenge(header: string | undefined): Record<string, string> {
	const params: Record<string, string> = {};
	const bearer = /^\s*Bearer\s+(.*)$/is.exec(header ?? '');
	if (!bearer) return params;
	for (const [, name, quoted, bare] of bearer[1].matchAll(/([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]+))/g)) {
		params[name.toLowerCase()] ??= quoted !== undefined ? quoted.replace(/\\(.)/g, '$1') : bare;
	}
	return params;
}

const onOrigin = (address: unknown, origin: string): address is string => typeof address === 'string' && URL.parse(address)?.origin === origin;
const withoutSlash = (address: string) => URL.parse(address)?.href.replace(/\/$/, '');

async function readText(response: Response): Promise<string> {
	const reader = response.body?.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (let part = await reader?.read(); part && !part.done; part = await reader!.read()) {
		size += part.value.byteLength;
		if (size > MAX_DOCUMENT_BYTES) {
			await reader!.cancel();
			throw new Error('answer too large');
		}
		chunks.push(part.value);
	}
	return Buffer.concat(chunks).toString('utf8');
}

export type DiscoveryOptions = { fetchImpl?: Fetch; timeoutMs?: number; env?: Env; nodeVersion?: string };

export async function discover(mcpUrl: string, options: DiscoveryOptions = {}): Promise<Discovery> {
	const fetchImpl = options.fetchImpl ?? fetch;
	const timeoutMs = options.timeoutMs ?? OAUTH_REQUEST_TIMEOUT_MS;
	const mcp = new URL(mcpUrl);
	const origin = mcp.origin;

	// 1. One request without a token, for the 401 and its challenge. A POST:
	// the service answers a GET with 405 before it looks at the sign-in.
	let first: Response;
	try {
		first = await fetchImpl(mcpUrl, {
			method: 'POST',
			headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 'spotlight-sign-in', method: 'ping' }),
			redirect: 'manual',
			signal: AbortSignal.timeout(timeoutMs),
		});
		await first.body?.cancel().catch(() => undefined);
	} catch {
		throw new EditorialError(unreachableMessage(mcpUrl, options.env ?? process.env, options.nodeVersion ?? process.versions.node));
	}
	if (first.status >= 300 && first.status < 400) {
		throw new EditorialRefused('refused: the Editorial MCP answered with a redirect; Spotlight does not follow it');
	}
	if (first.status >= 500) throw new EditorialError(`the newsroom service answered HTTP ${first.status}. Nothing was sent. Try again shortly`);
	const challenge = first.status === 401 ? parseChallenge(first.headers.get('www-authenticate') ?? undefined) : {};

	// A metadata document, or nothing when it is not at this address (a
	// redirect included: it is never followed).
	const document = async (address: string): Promise<Record<string, unknown> | undefined> => {
		let response: Response;
		let text: string;
		try {
			response = await fetchImpl(address, { headers: { accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
			if (response.status !== 200) {
				await response.body?.cancel().catch(() => undefined);
				if (response.status >= 500) throw new Error('server error');
				return undefined;
			}
			text = await readText(response);
		} catch {
			throw new EditorialError(`the newsroom service (${mcp.host}) stopped answering during sign-in. Try again shortly`);
		}
		try {
			const value = JSON.parse(text) as unknown;
			return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
		} catch {
			return undefined;
		}
	};
	const firstDocument = async (addresses: string[]) => {
		for (const address of [...new Set(addresses)]) {
			const found = await document(address);
			if (found) return found;
		}
		return undefined;
	};

	// The protected-resource metadata: where the challenge says, else the
	// well-known addresses for the path as given, with its trailing slash
	// toggled, then the root.
	const named = challenge.resource_metadata;
	if (named !== undefined && !onOrigin(named, origin)) throw new SignInSetupError('its resource metadata is not on the Editorial MCP\'s host');
	const path = mcp.pathname;
	const toggled = path.endsWith('/') ? path.slice(0, -1) : `${path}/`;
	const wellKnown = `${origin}/.well-known/oauth-protected-resource`;
	const prm = await firstDocument([...(named ? [named] : []), ...(path === '/' ? [] : [`${wellKnown}${path}`, `${wellKnown}${toggled}`]), wellKnown]);
	if (!prm) throw new SignInSetupError('it publishes no protected-resource metadata');

	// 2. The metadata must be this MCP's (RFC 9728 §3.3), ignoring a trailing slash.
	const resource = prm.resource;
	if (typeof resource !== 'string' || withoutSlash(resource) === undefined || withoutSlash(resource) !== withoutSlash(mcpUrl)) {
		throw new SignInSetupError('its resource metadata names another resource than SPOTLIGHT_EDITORIAL_MCP_URL');
	}

	// 3. The first authorization server on the MCP's origin, kept verbatim.
	const servers = Array.isArray(prm.authorization_servers) ? prm.authorization_servers : [];
	const issuer = servers.find((server): server is string => onOrigin(server, origin));
	if (!issuer) throw new SignInSetupError('it names no authorization server on the Editorial MCP\'s host');
	const issuerPath = new URL(issuer).pathname.replace(/\/$/, '');
	const metadata = await firstDocument([
		`${origin}/.well-known/oauth-authorization-server${issuerPath}`,
		`${origin}/.well-known/openid-configuration${issuerPath}`,
		...(issuerPath ? [`${origin}${issuerPath}/.well-known/openid-configuration`] : []),
	]);
	if (!metadata) throw new SignInSetupError('its authorization server publishes no metadata');

	// 4. RFC 8414 §3.3: the issuer is compared exactly, with no normalising.
	if (metadata.issuer !== issuer) throw new SignInSetupError('its authorization server\'s issuer does not match its resource metadata');
	// 5.
	if (!Array.isArray(metadata.code_challenge_methods_supported) || !metadata.code_challenge_methods_supported.includes('S256')) {
		throw new SignInSetupError('its authorization server does not support PKCE with S256');
	}
	// 6. No dynamic registration: the client ID is a metadata document.
	if (metadata.client_id_metadata_document_supported !== true) {
		throw new SignInSetupError('its authorization server does not accept a client ID metadata document');
	}
	// 7.
	if (!onOrigin(metadata.authorization_endpoint, origin) || !onOrigin(metadata.token_endpoint, origin)) {
		throw new SignInSetupError('its authorization or token endpoint is not on the Editorial MCP\'s host');
	}
	// 8.
	const supported = Array.isArray(prm.scopes_supported) ? prm.scopes_supported.filter((scope): scope is string => typeof scope === 'string') : undefined;
	const scopes = challenge.scope ? challenge.scope.split(/\s+/).filter(Boolean) : supported?.length ? supported : undefined;
	return {
		resource,
		issuer,
		authorizationEndpoint: metadata.authorization_endpoint,
		tokenEndpoint: metadata.token_endpoint,
		scopes,
		issRequired: metadata.authorization_response_iss_parameter_supported === true,
	};
}

// ── PKCE and the authorization request ───────────────────────────────────────

export function pkce(): { verifier: string; challenge: string } {
	const verifier = base64url(randomBytes(32));
	return { verifier, challenge: base64url(createHash('sha256').update(verifier).digest()) };
}

export function authorizationUrl(discovery: Discovery, request: { clientId: string; redirectUri: string; state: string; challenge: string }): string {
	const url = new URL(discovery.authorizationEndpoint);
	url.searchParams.set('response_type', 'code');
	url.searchParams.set('client_id', request.clientId);
	url.searchParams.set('redirect_uri', request.redirectUri);
	url.searchParams.set('state', request.state);
	url.searchParams.set('code_challenge', request.challenge);
	url.searchParams.set('code_challenge_method', 'S256');
	url.searchParams.set('resource', discovery.resource);
	if (discovery.scopes) url.searchParams.set('scope', discovery.scopes.join(' '));
	return url.href;
}

// ── Loopback sign-in ─────────────────────────────────────────────────────────

const DENIED =
	'the newsroom refused the sign-in (access denied). If no page appeared in the browser, an earlier Deny was remembered: clear the newsroom site\'s cookies in that browser, then run this again. Nothing was sent.';
const TIMED_OUT = (minutes: string) =>
	`nobody completed the newsroom sign-in within ${minutes}, so Spotlight stopped. Nothing was sent. If the browser showed an error page instead of a sign-in, the newsroom could not load Spotlight's client document: try again shortly.`;

export type LoopbackOptions = {
	ports: readonly number[];
	timeoutMs: number;
	state: string;
	issuer: string;
	issRequired: boolean;
	// The sign-in address for the redirect URI actually bound.
	address(redirectUri: string): string;
	// Shows the address to the member; resolved once it is written out.
	show(address: string): Promise<void>;
	// One line for the member, with nothing from the request in it.
	note?(text: string): void;
};

export type LoopbackCallback = {
	code: string;
	redirectUri: string;
	// Answers the browser tab, once the code was exchanged (or not).
	finish(signedIn: boolean): void;
};

// Undefined once listening; otherwise why not (EADDRINUSE, EACCES, ...).
function listen(server: Server, port: number): Promise<string | undefined> {
	return new Promise((done) => {
		const failed = (error: NodeJS.ErrnoException) => done(error.code ?? 'UNKNOWN');
		server.once('error', failed);
		server.listen(port, '127.0.0.1', () => {
			server.off('error', failed);
			done(undefined);
		});
	});
}

// Why no sign-in port could be listened on, by each port's error code.
export function listenFailure(ports: readonly number[], codes: readonly string[]): string {
	const many = ports.length > 1;
	const named = `port${many ? 's' : ''} ${ports.join(' and ')} on this computer`;
	if (codes.some((code) => code === 'EACCES' || code === 'EPERM')) {
		return `the newsroom sign-in could not start: this shell may not listen on ${named} (a sandbox or a firewall rule). Run the command outside the sandbox. Nothing was sent.`;
	}
	if (codes.every((code) => code === 'EADDRINUSE')) {
		return `the newsroom sign-in could not start: ${named} ${many ? 'are' : 'is'} in use. Wait for another Spotlight sign-in to finish, or close the program using them, then run this again. Nothing was sent.`;
	}
	return `the newsroom sign-in could not start: listening on ${named} failed (${[...new Set(codes)].join(', ')}). Nothing was sent.`;
}

function sameText(a: string | null, b: string): boolean {
	if (a === null) return false;
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	return left.length === right.length && timingSafeEqual(left, right);
}

// Waits on 127.0.0.1 for the authorization server's redirect. Only a request
// to /callback with this sign-in's `state` (and the server's `iss`) ends the
// wait; anything else gets a 400 and the wait goes on, so neither a stray
// request nor a forged denial from a web page ends the sign-in. The answers
// are fixed texts that reflect nothing from the request.
export async function loopbackSignIn(options: LoopbackOptions): Promise<LoopbackCallback> {
	const plain = (response: ServerResponse, status: number, text: string, then?: () => void) => {
		response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close' });
		response.end(`${text}\n`, then);
	};
	let settle: ((outcome: { callback: LoopbackCallback } | { error: Error }) => void) | undefined;
	const settled = new Promise<{ callback: LoopbackCallback } | { error: Error }>((done) => (settle = done));
	let open = true;
	let noted = false;
	let redirectUri = '';
	const server = createServer((request: IncomingMessage, response: ServerResponse) => {
		const url = URL.parse(request.url ?? '', 'http://127.0.0.1');
		const query = url?.searchParams;
		const once = (name: string) => (query && query.getAll(name).length === 1 ? query.get(name) : null);
		const iss = once('iss');
		const stated = open && request.method === 'GET' && url?.pathname === '/callback' && sameText(once('state'), options.state);
		const ours = stated && (iss === null ? !options.issRequired && !query!.has('iss') : iss === options.issuer);
		// This sign-in's own callback, but not from the server it began at:
		// still refused and the wait goes on, and the member is told once, or
		// the run would look idle until it times out.
		if (stated && !ours && !noted) {
			noted = true;
			options.note?.('a sign-in callback with an unexpected issuer was ignored; still waiting for the newsroom sign-in.');
		}
		const error = once('error');
		const code = once('code');
		if (!ours || (!error && !code)) return plain(response, 400, 'This is not a Spotlight sign-in.');
		open = false;
		const close = () => {
			server.close();
			server.closeAllConnections();
		};
		if (error) {
			plain(response, 200, 'The sign-in did not complete. You can close this tab and return to Spotlight.', close);
			const named = /^[a-z_]{1,40}$/.test(error) ? error : 'an error';
			settle!({ error: new SignInError(error === 'access_denied' ? DENIED : `the newsroom sign-in did not complete (the newsroom answered ${named}). Nothing was sent; run this again.`) });
			return;
		}
		settle!({
			callback: {
				code: code!,
				redirectUri,
				finish: (signedIn) =>
					plain(response, 200, signedIn ? 'Signed in. You can close this tab.' : 'The sign-in did not complete. You can close this tab and return to Spotlight.', close),
			},
		});
	});
	let bound: number | undefined;
	const refusals: string[] = [];
	for (const port of options.ports) {
		const refusal = await listen(server, port);
		if (refusal === undefined) {
			bound = port;
			break;
		}
		refusals.push(refusal);
	}
	if (bound === undefined) throw new SignInError(listenFailure(options.ports, refusals));
	redirectUri = `http://127.0.0.1:${bound}/callback`;
	const timer = setTimeout(() => {
		if (!open) return;
		open = false;
		server.close();
		server.closeAllConnections();
		const minutes = options.timeoutMs >= 60_000 ? `${Math.round(options.timeoutMs / 60_000)} minutes` : `${Math.round(options.timeoutMs / 1000)} seconds`;
		settle!({ error: new SignInError(TIMED_OUT(minutes)) });
	}, options.timeoutMs);
	try {
		await options.show(options.address(redirectUri));
	} catch (error) {
		clearTimeout(timer);
		open = false;
		server.close();
		throw error;
	}
	const outcome = await settled;
	clearTimeout(timer);
	if ('error' in outcome) throw outcome.error;
	return outcome.callback;
}

// ── Token store ──────────────────────────────────────────────────────────────

// Why a run does not use the stored sign-in. 'memory': this store never
// keeps one (no keychain here); 'plain-http': nor for a plain-http server.
export type ReadOnlyCause = 'unwritable' | 'busy' | 'memory' | 'plain-http';
// 'changed': the stored item is no longer what this run read, so nothing was
// written. 'failed': the write itself failed.
export type SaveResult = 'saved' | 'changed' | 'failed';
export type StoreOps = { save(token: string): Promise<SaveResult>; remove(): Promise<SaveResult> };
export type StoreWork<T> = (stored: string | undefined, ops: StoreOps) => Promise<T>;

export interface TokenStore {
	// One piece of store work on the refresh token under `account`, with the
	// store's lock held for its whole length; or why the store is read-only
	// for this run, from then on.
	transact<T>(account: string, work: StoreWork<T>): Promise<{ value: T } | { readOnly: ReadOnlyCause }>;
}

// Keeps nothing: each run signs in. Linux, Windows.
export class MemoryStore implements TokenStore {
	readonly #cause: ReadOnlyCause;

	constructor(cause: 'memory' | 'plain-http' = 'memory') {
		this.#cause = cause;
	}

	async transact(): Promise<{ readOnly: ReadOnlyCause }> {
		return { readOnly: this.#cause };
	}
}

// What a backend does: get, set, delete and say whether it can be written.
// `get` answers undefined for an absent item and throws when it cannot tell.
export type StoreBackend = {
	get(account: string): Promise<string | undefined>;
	set(account: string, token: string): Promise<void>;
	delete(account: string): Promise<void>;
	probe(): Promise<boolean>;
	// Where this store's lock file lives, derived from the store, so two
	// stores never share a lock.
	readonly lockPath: string;
};

export const storeAccount = (resource: string, clientId: string) => sha256Hex(`${resource}\n${clientId}`);

// ── The store's lock ─────────────────────────────────────────────────────────
// The pattern of the case lock (lock.ts): a record published with `link`, a
// stale lock moved aside by rename and checked, release by the owner only.
// It differs in what stale means (a dead pid or an old record), in waiting,
// and in what a failure to write means (the store is read-only).

type StoreLockRecord = { pid: number; started_at: string; id: string };
export type StoreLock = { release(): void };
export type LockFs = {
	mkdirSync: typeof mkdirSync;
	writeFileSync: typeof writeFileSync;
	linkSync: typeof linkSync;
	renameSync: typeof renameSync;
};
export type LockOptions = { waitMs?: number; staleMs?: number; pollMs?: number; clock?: () => number; fs?: Partial<LockFs> };

export const LOCK_WAIT_MS = 4 * 60_000;
export const LOCK_STALE_MS = 3 * 60_000;
const UNREADABLE_GRACE_MS = 2_000;
const CANNOT_WRITE = new Set(['EPERM', 'EACCES', 'EROFS']);
const cannotWrite = (error: unknown) => CANNOT_WRITE.has((error as NodeJS.ErrnoException).code ?? '');

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

function readLock(path: string): StoreLockRecord | undefined {
	try {
		const value = JSON.parse(readFileSync(path, 'utf8')) as StoreLockRecord;
		// A record without a time cannot be judged by age: unreadable, like lock.ts's.
		return typeof value.pid === 'number' && typeof value.id === 'string' && Number.isFinite(Date.parse(value.started_at)) ? value : undefined;
	} catch {
		return undefined;
	}
}

// The lock, or why not: 'unwritable' when the lock file cannot be created
// here (its folder, the record, the link or the take-over rename answers
// EPERM or EACCES, as in a sandboxed shell), 'busy' when another run held it
// for the whole wait.
export async function acquireStoreLock(path: string, options: LockOptions = {}): Promise<StoreLock | 'unwritable' | 'busy'> {
	const clock = options.clock ?? Date.now;
	const fs: LockFs = { mkdirSync, writeFileSync, linkSync, renameSync, ...options.fs };
	const waitMs = options.waitMs ?? LOCK_WAIT_MS;
	const staleMs = options.staleMs ?? LOCK_STALE_MS;
	const record: StoreLockRecord = { pid: process.pid, started_at: new Date(clock()).toISOString(), id: randomBytes(12).toString('hex') };
	const temporary = `${path}.${process.pid}.${record.id}.new`;
	try {
		fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		fs.writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
	} catch (error) {
		if (cannotWrite(error)) return 'unwritable';
		throw error;
	}
	const deadline = clock() + waitMs;
	try {
		for (;;) {
			try {
				// The record's time is when the lock was taken, not when the wait began.
				record.started_at = new Date(clock()).toISOString();
				fs.writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
				fs.linkSync(temporary, path);
				return {
					release() {
						if (readLock(path)?.id === record.id) rmSync(path, { force: true });
					},
				};
			} catch (error) {
				if (cannotWrite(error)) return 'unwritable';
				if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
			}
			const holder = readLock(path);
			let stale: boolean;
			if (holder) {
				stale = !isAlive(holder.pid) || clock() - Date.parse(holder.started_at) > staleMs;
			} else {
				// No readable record: being written, or left by a crash mid-write.
				try {
					stale = Date.now() - statSync(path).mtimeMs >= UNREADABLE_GRACE_MS;
				} catch {
					continue; // gone meanwhile
				}
			}
			if (!stale) {
				if (clock() >= deadline) return 'busy';
				await new Promise((done) => setTimeout(done, options.pollMs ?? 200));
				continue;
			}
			// Move the stale lock aside, then check that what moved is the record
			// judged stale. If a faster run took the lock over in between, its
			// fresh lock moved instead: put it back (link, never replacing).
			const sideline = `${path}.stale-${process.pid}-${randomBytes(4).toString('hex')}`;
			try {
				fs.renameSync(path, sideline);
			} catch (error) {
				if (cannotWrite(error)) return 'unwritable';
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
				continue;
			}
			const moved = readLock(sideline);
			if (moved?.id !== holder?.id) {
				try {
					fs.linkSync(sideline, path);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
				}
			}
			rmSync(sideline, { force: true });
			if (clock() >= deadline) return 'busy';
		}
	} finally {
		rmSync(temporary, { force: true });
	}
}

// The lock, the writability probe and compare-before-write, over a backend
// that only gets, sets, deletes and probes.
export class PersistentStore implements TokenStore {
	readonly backend: StoreBackend;
	readonly #lock: LockOptions;
	#readOnly: ReadOnlyCause | undefined;

	constructor(backend: StoreBackend, lock: LockOptions = {}) {
		this.backend = backend;
		this.#lock = lock;
	}

	async transact<T>(account: string, work: StoreWork<T>): Promise<{ value: T } | { readOnly: ReadOnlyCause }> {
		if (this.#readOnly) return { readOnly: this.#readOnly };
		const stop = (cause: ReadOnlyCause) => ({ readOnly: (this.#readOnly = cause) });
		// 1. The lock. A store whose lock cannot be created is read-only.
		const lock = await acquireStoreLock(this.backend.lockPath, this.#lock);
		if (typeof lock === 'string') return stop(lock);
		try {
			// 2. The probe: a separate dummy item, never the token's.
			if (!(await this.backend.probe().catch(() => false))) return stop('unwritable');
			// 3. The item, and the one piece of work.
			let stored: string | undefined;
			try {
				stored = await this.backend.get(account);
			} catch {
				return stop('unwritable');
			}
			// 4. Compare before write: a save or delete goes ahead only while
			// the item still holds what this run read.
			const guarded = async (write: () => Promise<void>, after: string | undefined): Promise<SaveResult> => {
				try {
					if ((await this.backend.get(account)) !== stored) return 'changed';
					await write();
					stored = after;
					return 'saved';
				} catch {
					this.#readOnly = 'unwritable';
					return 'failed';
				}
			};
			return {
				value: await work(stored, {
					save: (token) => guarded(() => this.backend.set(account, token), token),
					remove: () => guarded(() => this.backend.delete(account), undefined),
				}),
			};
		} finally {
			// 5.
			lock.release();
		}
	}
}

// ── The macOS keychain ───────────────────────────────────────────────────────

export const KEYCHAIN_SERVICE = 'Spotlight Editorial MCP';
export const KEYCHAIN_PROBE_SERVICE = 'Spotlight Editorial MCP probe';
export const KEYCHAIN_PROBE_ACCOUNT = '70726f6265'; // "probe"
const KEYCHAIN_TIMEOUT_MS = 10_000;
export const MAX_STORED_TOKEN_BYTES = 2048;
const STORABLE_TOKEN = /^[A-Za-z0-9._~+/=-]+$/;
const ITEM_NOT_FOUND = 44; // errSecItemNotFound (-25300) as an exit status

// One `security -i` command line. `security -i` reads stdin in lines of about
// 4 KB and runs any overflow as a second command, so everything on the line
// is checked: the account is hex, the token has a strict character set and a
// length limit, and a keychain path has nothing that ends a quoted word.
export function keychainCommand(
	verb: 'find' | 'add' | 'delete',
	item: { service: string; account: string; token?: string; keychain?: string },
): string {
	if (!/^[0-9a-f]{1,64}$/.test(item.account)) throw new Error('the keychain account is not a hex digest');
	if (!/^[A-Za-z0-9 ]{1,64}$/.test(item.service)) throw new Error('the keychain service name is not plain text');
	if (item.keychain !== undefined && (!/^\/[^"\\\n\r\0]{1,1000}$/.test(item.keychain) || Buffer.byteLength(item.keychain) > 1000)) {
		throw new Error('the keychain path cannot be passed to security safely');
	}
	const words = [`-s "${item.service}"`, `-a "${item.account}"`];
	if (verb === 'add') {
		const token = item.token ?? '';
		if (!STORABLE_TOKEN.test(token) || Buffer.byteLength(token) > MAX_STORED_TOKEN_BYTES) {
			throw new Error('the sign-in the newsroom issued cannot be stored in the keychain safely (its length or characters)');
		}
		words.unshift('-U');
		words.push(`-w "${token}"`);
	} else if (verb === 'find') {
		words.push('-w');
	}
	if (item.keychain !== undefined) words.push(`"${item.keychain}"`);
	return `${verb}-generic-password ${words.join(' ')}\n`;
}

export type KeychainOptions = {
	// A keychain file other than the member's login keychain (tests).
	keychain?: string;
	spawn?: typeof nodeSpawn;
	timeoutMs?: number;
	home?: string;
};

// The refresh token as one generic-password item, through /usr/bin/security.
// One `security -i` process per command, with the command on stdin, so no
// secret is ever a process argument. Its output is treated as secret and
// never reaches a message.
export class KeychainBackend implements StoreBackend {
	readonly lockPath: string;
	readonly #options: KeychainOptions;

	constructor(options: KeychainOptions = {}) {
		this.#options = options;
		this.lockPath = options.keychain ? `${options.keychain}.lock` : join(options.home ?? homedir(), 'Library', 'Caches', 'Spotlight', 'editorial-auth.lock');
	}

	#run(command: string): Promise<{ status: number | null; stdout: string }> {
		return new Promise((done) => {
			const env = Object.fromEntries(['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'PATH'].flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])));
			const child = (this.#options.spawn ?? nodeSpawn)('/usr/bin/security', ['-i'], { stdio: ['pipe', 'pipe', 'ignore'], env });
			let stdout = '';
			const timer = setTimeout(() => child.kill('SIGKILL'), this.#options.timeoutMs ?? KEYCHAIN_TIMEOUT_MS);
			child.stdout!.on('data', (chunk) => (stdout += chunk));
			child.on('error', () => {
				clearTimeout(timer);
				done({ status: null, stdout: '' });
			});
			child.on('close', (code) => {
				clearTimeout(timer);
				done({ status: code, stdout });
			});
			child.stdin!.on('error', () => undefined);
			child.stdin!.end(command);
		});
	}

	async #find(service: string, account: string): Promise<string | undefined> {
		const found = await this.#run(keychainCommand('find', { service, account, keychain: this.#options.keychain }));
		if (found.status === ITEM_NOT_FOUND) return undefined;
		const value = found.stdout.replace(/\r?\n$/, '');
		if (found.status !== 0 || !STORABLE_TOKEN.test(value)) throw new Error('the keychain item could not be read');
		return value;
	}

	async #add(service: string, account: string, token: string): Promise<void> {
		const added = await this.#run(keychainCommand('add', { service, account, token, keychain: this.#options.keychain }));
		// The exit status and a read-back both have to agree.
		if (added.status !== 0 || (await this.#find(service, account)) !== token) throw new Error('the keychain item could not be written');
	}

	async #delete(service: string, account: string): Promise<void> {
		const removed = await this.#run(keychainCommand('delete', { service, account, keychain: this.#options.keychain }));
		if (removed.status !== 0 && removed.status !== ITEM_NOT_FOUND) throw new Error('the keychain item could not be deleted');
	}

	get(account: string): Promise<string | undefined> {
		return this.#find(KEYCHAIN_SERVICE, account);
	}

	set(account: string, token: string): Promise<void> {
		return this.#add(KEYCHAIN_SERVICE, account, token);
	}

	delete(account: string): Promise<void> {
		return this.#delete(KEYCHAIN_SERVICE, account);
	}

	// Writes and deletes a dummy item of its own, so it can never overwrite a
	// newer token. A locked keychain or a timeout counts as not writable. The
	// item's account is fixed and the store's lock allows one probe at a time,
	// so a run interrupted between the write and the delete leaves at most one
	// item, which the next probe overwrites and deletes.
	async probe(): Promise<boolean> {
		const account = KEYCHAIN_PROBE_ACCOUNT;
		try {
			await this.#add(KEYCHAIN_PROBE_SERVICE, account, randomBytes(16).toString('hex'));
			await this.#delete(KEYCHAIN_PROBE_SERVICE, account);
			return true;
		} catch {
			return false;
		}
	}
}

// The store a run uses unless it is given one: the keychain on macOS, memory
// elsewhere. A plain-http Editorial MCP (a loopback development server) never
// gets a stored sign-in: whatever later listens on that port would be sent it.
export function defaultTokenStore(mcpUrl: string, platform: NodeJS.Platform = process.platform, keychain: KeychainOptions = {}): TokenStore {
	if (new URL(mcpUrl).protocol !== 'https:') return new MemoryStore('plain-http');
	return platform === 'darwin' ? new PersistentStore(new KeychainBackend(keychain)) : new MemoryStore();
}

// ── The session ──────────────────────────────────────────────────────────────

export const BROWSER_OPENED = 'a browser was opened for the newsroom sign-in. Use the address above only if no sign-in page appeared; once the sign-in is done, that address no longer works.';
export const BROWSER_NOT_OPENED = 'no browser could be opened from here. Open the address above in a browser to sign in to the newsroom.';

const WARNINGS: Record<ReadOnlyCause | 'changed' | 'no-refresh' | 'unsaved', string> = {
	unwritable:
		'this host cannot keep the newsroom sign-in (the keychain cannot be written from here, as in a sandboxed shell, or it is locked), so each run asks for one browser sign-in. Running the command outside the sandbox, with the keychain unlocked, avoids that.',
	unsaved:
		'the newsroom sign-in could not be saved in the keychain (the keychain did not take it, or the sign-in is of a size or kind it cannot hold), so it lasts for this run and the next run asks again.',
	'plain-http': 'the newsroom sign-in is not kept for a plain-http Editorial MCP; it lasts for this run, and the next run asks again.',
	busy: 'another run is using the stored newsroom sign-in, so this run asked for a sign-in of its own.',
	memory: 'the newsroom sign-in is kept only on macOS; here it lasts for this run, and the next run asks again.',
	changed: 'the stored newsroom sign-in changed while this run was using it, so this run keeps its own for now and stored nothing.',
	'no-refresh': 'the newsroom issued a sign-in that cannot be renewed, so it lasts for this run only and the run may ask once more.',
};

// An OAuth `error` answer of the token endpoint; only its code is ever shown.
class OAuthError extends Error {
	readonly code: string;
	constructor(code: string) {
		super(code);
		this.code = code;
	}
}

type Tokens = { access: string; refresh: string | undefined; expiresIn: number | undefined };

export type OAuthSessionOptions = {
	// The Editorial MCP's address (SPOTLIGHT_EDITORIAL_MCP_URL).
	url: string;
	// The client ID: an https address of a Client ID Metadata Document.
	clientId: string;
	store: TokenStore;
	redactor?: Redactor;
	// Writes one line the member must see (the sign-in address); resolved
	// once it is written out.
	say(line: string): Promise<void> | void;
	// A warning for the member; it names no secret.
	warn?(text: string): void;
	// Tries to open the sign-in address in the member's browser.
	openBrowser?(address: string): Promise<unknown>;
	// The loopback ports to try, in order. Fixed, because the newsroom
	// remembers consent for the exact redirect URI, port included.
	ports?: readonly number[];
	signInTimeoutMs?: number;
	requestTimeoutMs?: number;
	fetchImpl?: Fetch;
	clock?: () => number;
	env?: Env;
	nodeVersion?: string;
};

export function validClientId(value: string): boolean {
	const url = URL.parse(value);
	return !!url && url.protocol === 'https:' && !url.username && !url.password && url.pathname.length > 1 && !url.hash;
}

// The newsroom sign-in of one run: a TokenSource that signs in through the
// browser when it has to, refreshes before expiry and once on a 401, and
// keeps the refresh token in the store when the store can be written.
export class OAuthSession implements TokenSource {
	readonly redactor: Redactor;
	readonly #options: OAuthSessionOptions;
	readonly #clock: () => number;
	#discovery: Promise<Discovery> | undefined;
	#access: { token: string; freshUntil: number | undefined } | undefined;
	// The refresh token this run uses, and whether it is the stored one
	// (shared with other runs, refreshed only under the store's lock).
	#refresh: string | undefined;
	#shared = false;
	// Set once the store turned out read-only: never touched again this run.
	#memoryOnly = false;
	#started = false;
	// One browser sign-in per run after the first.
	#recovered = false;
	#queue: Promise<unknown> = Promise.resolve();
	readonly #warned = new Set<string>();

	constructor(options: OAuthSessionOptions) {
		this.#options = options;
		this.redactor = options.redactor ?? new Redactor();
		this.#clock = options.clock ?? Date.now;
	}

	// One at a time: a sign-in or refresh in flight is shared by every caller.
	#exclusive<T>(work: () => Promise<T>): Promise<T> {
		const run = this.#queue.then(work, work);
		this.#queue = run.catch(() => undefined);
		return run;
	}

	#fresh(): string | undefined {
		const access = this.#access;
		return access && (access.freshUntil === undefined || this.#clock() < access.freshUntil) ? access.token : undefined;
	}

	async token(): Promise<string> {
		return this.#fresh() ?? this.#exclusive(async () => this.#fresh() ?? this.#obtain());
	}

	async renew(sent: string): Promise<string | undefined> {
		return this.#exclusive(async () => {
			// Another request's renewal already replaced the refused token.
			if (this.#access && this.#access.token !== sent) return this.#access.token;
			this.#access = undefined;
			return this.#obtain();
		});
	}

	#warn(cause: keyof typeof WARNINGS): void {
		if (this.#warned.has(cause)) return;
		this.#warned.add(cause);
		this.#options.warn?.(WARNINGS[cause]);
	}

	#discover(): Promise<Discovery> {
		this.#discovery ??= discover(this.#options.url, {
			fetchImpl: this.#options.fetchImpl,
			timeoutMs: this.#options.requestTimeoutMs,
			env: this.#options.env,
			nodeVersion: this.#options.nodeVersion,
		}).catch((error) => {
			this.#discovery = undefined;
			throw error;
		});
		return this.#discovery;
	}

	#use(tokens: Tokens): string {
		const lifetime = tokens.expiresIn === undefined ? undefined : tokens.expiresIn * 1000;
		// Refreshed ahead of expiry by min(60 s, half the lifetime). Without
		// expires_in there is no refresh ahead; the 401 path covers it.
		this.#access = { token: tokens.access, freshUntil: lifetime === undefined ? undefined : this.#clock() + lifetime - Math.min(60_000, lifetime / 2) };
		return tokens.access;
	}

	// A new access token: the first of the run, or one to replace an expired
	// or refused one. Discovery always runs first, outside the store's lock.
	async #obtain(): Promise<string> {
		const discovery = await this.#discover();
		const first = !this.#started;
		this.#started = true;
		if (!this.#memoryOnly && (first || this.#shared)) return this.#refreshStored(discovery, first);
		if (this.#refresh) {
			// This run's own sign-in: refreshed without the lock, never stored.
			try {
				const tokens = await this.#grant(discovery, { grant_type: 'refresh_token', refresh_token: this.#refresh });
				this.#refresh = tokens.refresh ?? this.#refresh;
				return this.#use(tokens);
			} catch (error) {
				if (!(error instanceof OAuthError && error.code === 'invalid_grant')) throw this.#failed(error);
				this.#refresh = undefined;
			}
		}
		return this.#use(await this.#signIn(discovery, 'again'));
	}

	// Under the store's lock: read the stored token (another run may have
	// rotated it), refresh it and save the rotated one before the new access
	// token is used.
	async #refreshStored(discovery: Discovery, first: boolean): Promise<string> {
		const account = storeAccount(discovery.resource, this.#options.clientId);
		const done = await this.#options.store.transact(account, async (stored, ops) => {
			if (stored === undefined) return { state: 'absent' as const };
			this.redactor.add(stored);
			let tokens: Tokens;
			try {
				tokens = await this.#grant(discovery, { grant_type: 'refresh_token', refresh_token: stored });
			} catch (error) {
				if (!(error instanceof OAuthError && error.code === 'invalid_grant')) throw this.#failed(error);
				// Expired, revoked or already rotated: the stored token is dead.
				await ops.remove();
				return { state: 'dead' as const };
			}
			// A refresh that returns no new refresh token keeps the old one.
			const next = tokens.refresh ?? stored;
			return { state: 'refreshed' as const, tokens, next, kept: next === stored ? ('saved' as const) : await ops.save(next) };
		});
		if ('readOnly' in done) {
			this.#readOnly(done.readOnly);
			return this.#use(await this.#signIn(discovery, first ? 'first' : 'again'));
		}
		const outcome = done.value;
		if (outcome.state === 'refreshed') {
			this.#refresh = outcome.next;
			this.#shared = outcome.kept === 'saved';
			if (outcome.kept === 'failed') this.#readOnly('unsaved');
			if (outcome.kept === 'changed') this.#warn('changed');
			return this.#use(outcome.tokens);
		}
		// No stored token, or a dead one: sign in with the lock released, then
		// take it again and save, unless another run saved one meanwhile.
		const tokens = await this.#signIn(discovery, first && outcome.state === 'absent' ? 'first' : 'again');
		this.#shared = false;
		if (tokens.refresh) {
			const refresh = tokens.refresh;
			const saved = await this.#options.store.transact(account, async (stored, ops) => (stored === undefined ? ops.save(refresh) : ('changed' as const)));
			if ('readOnly' in saved) this.#readOnly(saved.readOnly);
			else if (saved.value === 'failed') this.#readOnly('unsaved');
			else this.#shared = saved.value === 'saved';
		}
		return this.#use(tokens);
	}

	#readOnly(cause: ReadOnlyCause | 'unsaved'): void {
		this.#memoryOnly = true;
		this.#shared = false;
		this.#warn(cause);
	}

	// The browser sign-in. 'first': the run had no sign-in to use. 'again':
	// the one it had was lost; allowed once per run.
	async #signIn(discovery: Discovery, why: 'first' | 'again'): Promise<Tokens> {
		if (why === 'again') {
			if (this.#recovered) throw new SignInError('the newsroom sign-in was lost twice in one run, so Spotlight stopped. Run this again to sign in.');
			this.#recovered = true;
		}
		const { clientId } = this.#options;
		const { verifier, challenge } = pkce();
		this.redactor.add(verifier);
		const state = base64url(randomBytes(24));
		const callback = await loopbackSignIn({
			ports: this.#options.ports ?? SIGN_IN_PORTS,
			timeoutMs: this.#options.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS,
			state,
			issuer: discovery.issuer,
			issRequired: discovery.issRequired,
			address: (redirectUri) => authorizationUrl(discovery, { clientId, redirectUri, state, challenge }),
			note: (text) => this.#options.warn?.(text),
			// Always printed, and flushed before the wait: an `open` that exits
			// 0 may still have shown nothing. The address holds no secret.
			show: async (address) => {
				await this.#options.say(`${SIGN_IN_URL_PREFIX}${address}`);
				// Whether the address above is still needed: a browser that
				// opened may finish the sign-in by itself within seconds, and
				// the address then leads to a listener that has closed.
				void this.#options.openBrowser?.(address).then(
					(result) => (result as { ok?: boolean } | undefined)?.ok === true,
					() => false,
				).then((opened) => this.#options.warn?.(opened ? BROWSER_OPENED : BROWSER_NOT_OPENED));
			},
		});
		this.redactor.add(callback.code);
		let signedIn = false;
		try {
			const tokens = await this.#grant(discovery, { grant_type: 'authorization_code', code: callback.code, redirect_uri: callback.redirectUri, code_verifier: verifier });
			signedIn = true;
			this.#refresh = tokens.refresh;
			if (!tokens.refresh) this.#warn('no-refresh');
			return tokens;
		} catch (error) {
			if (error instanceof OAuthError && error.code === 'invalid_grant') {
				throw new SignInError('the newsroom sign-in did not complete (the code was not accepted). Nothing was sent; run this again.');
			}
			throw this.#failed(error);
		} finally {
			callback.finish(signedIn);
		}
	}

	// What a token-endpoint failure other than `invalid_grant` means: the
	// stored token is kept and the run stops (exit code 5).
	#failed(error: unknown): unknown {
		if (!(error instanceof OAuthError)) return error;
		if (error.code === 'invalid_client') {
			return new EditorialError(
				'the newsroom service rejected Spotlight\'s client ID. Check SPOTLIGHT_EDITORIAL_MCP_CLIENT_ID, or try again shortly: the newsroom may be redeploying. The stored sign-in was kept',
			);
		}
		return new EditorialError(`the newsroom's sign-in service answered with an error (${error.code}). The stored sign-in was kept; try again shortly`);
	}

	// One request to the token endpoint. Its answer is never quoted: an error
	// carries only the OAuth error code.
	async #grant(discovery: Discovery, grant: Record<string, string>): Promise<Tokens> {
		const body = new URLSearchParams({ ...grant, client_id: this.#options.clientId, resource: discovery.resource });
		let response: Response;
		let text: string;
		try {
			response = await (this.#options.fetchImpl ?? fetch)(discovery.tokenEndpoint, {
				method: 'POST',
				headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
				body: body.toString(),
				redirect: 'manual',
				signal: AbortSignal.timeout(this.#options.requestTimeoutMs ?? OAUTH_REQUEST_TIMEOUT_MS),
			});
			if (response.status >= 300 && response.status < 400) {
				await response.body?.cancel().catch(() => undefined);
				throw new EditorialRefused('refused: the newsroom\'s sign-in service answered with a redirect; Spotlight does not follow it');
			}
			text = await readText(response);
		} catch (error) {
			if (error instanceof EditorialRefused) throw error;
			throw new EditorialError('the newsroom\'s sign-in service could not be reached. The stored sign-in was kept; try again shortly');
		}
		if (response.status >= 500) throw new EditorialError(`the newsroom's sign-in service answered HTTP ${response.status}. The stored sign-in was kept; try again shortly`);
		let answer: Record<string, unknown> = {};
		try {
			const parsed = JSON.parse(text) as unknown;
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) answer = parsed as Record<string, unknown>;
		} catch {
			// unreadable, below
		}
		for (const name of ['access_token', 'refresh_token', 'id_token']) {
			if (typeof answer[name] === 'string') this.redactor.add(answer[name]);
		}
		if (typeof answer.error === 'string') throw new OAuthError(/^[a-z_]{1,40}$/.test(answer.error) ? answer.error : 'unreadable_error');
		const expiresIn = answer.expires_in;
		if (response.status !== 200 || typeof answer.access_token !== 'string' || !answer.access_token || typeof answer.token_type !== 'string' || answer.token_type.toLowerCase() !== 'bearer') {
			throw new OAuthError('unreadable_token_answer');
		}
		return {
			access: answer.access_token,
			refresh: typeof answer.refresh_token === 'string' && answer.refresh_token ? answer.refresh_token : undefined,
			expiresIn: typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : undefined,
		};
	}
}
