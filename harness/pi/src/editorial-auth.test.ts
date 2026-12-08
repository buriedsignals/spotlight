// The newsroom sign-in without the launcher (editorial-auth.ts): discovery
// and its checks, PKCE and the loopback callback, the token store with its
// lock, the keychain's command lines, and OAuthSession against the fake
// Editorial service in OAuth mode. No network, no real keychain.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { EditorialClient, EditorialCredentialError, EditorialError, EditorialRefused, stopsTheNewsroomCase } from './editorial.ts';
import {
	BROWSER_NOT_OPENED,
	BROWSER_OPENED,
	KEYCHAIN_PROBE_ACCOUNT,
	KEYCHAIN_PROBE_SERVICE,
	KEYCHAIN_SERVICE,
	KeychainBackend,
	MAX_STORED_TOKEN_BYTES,
	MemoryStore,
	OAuthSession,
	PersistentStore,
	SIGN_IN_URL_PREFIX,
	SignInError,
	SignInSettingError,
	SignInSetupError,
	acquireStoreLock,
	authorizationUrl,
	defaultTokenStore,
	discover,
	keychainCommand,
	listenFailure,
	loopbackSignIn,
	parseChallenge,
	pkce,
	refusePlainHttpThroughProxy,
	storeAccount,
	unreachableMessage,
	validClientId,
} from './editorial-auth.ts';
import type { Discovery, TokenStore } from './editorial-auth.ts';
import { FAKE_CLIENT_ID, followSignIn, startFakeEditorial } from './test-support/fake-editorial.ts';
import type { FakeEditorial, FakeOAuthOptions } from './test-support/fake-editorial.ts';
import { FileBackend } from './test-support/file-store.ts';

type Recorded = { status: number; headers: Record<string, string>; body: unknown };
const FIXTURE = JSON.parse(readFileSync(new URL('./test-support/fixtures/field-press-oauth.json', import.meta.url), 'utf8')) as Record<string, Record<string, Recorded> & Recorded>;
const SERVER = 'http://127.0.0.1:8000';
const PRM = '/.well-known/oauth-protected-resource/mcp/';
const AS = '/.well-known/oauth-authorization-server';

async function scratch(t: TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), 'spotlight-auth-'));
	t.after(async () => {
		chmodSync(dir, 0o700);
		await rm(dir, { recursive: true, force: true });
	});
	return dir;
}

async function freePorts(count: number): Promise<number[]> {
	const servers = await Promise.all(
		Array.from({ length: count }, async () => {
			const server = createServer();
			await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
			return server;
		}),
	);
	const ports = servers.map((server) => (server.address() as AddressInfo).port);
	await Promise.all(servers.map((server) => new Promise((done) => server.close(done))));
	return ports;
}

// ── Discovery ────────────────────────────────────────────────────────────────

// The recorded Field Press server as a fetch: `change` edits the recording.
function recordedServer(change: (routes: Record<string, Recorded>) => void = () => undefined) {
	const routes: Record<string, Recorded> = structuredClone({
		'POST /mcp': FIXTURE.mcp_without_token['POST /mcp'],
		'POST /mcp/': FIXTURE.mcp_without_token['POST /mcp/'],
		...Object.fromEntries(Object.entries(FIXTURE.protected_resource).map(([path, answer]) => [`GET ${path}`, answer])),
		...Object.fromEntries(Object.entries(FIXTURE.authorization_server).map(([path, answer]) => [`GET ${path}`, answer])),
	});
	change(routes);
	const asked: string[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const key = `${init?.method ?? 'GET'} ${url.pathname}`;
		asked.push(key);
		assert.equal(init?.redirect, 'manual', 'no request follows a redirect');
		assert.equal(new Headers(init?.headers).get('authorization'), null);
		const answer = url.origin === SERVER ? routes[key] : undefined;
		if (!answer) return new Response('{"detail":"Not Found"}', { status: 404 });
		return new Response(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body), { status: answer.status, headers: answer.headers });
	}) as typeof fetch;
	return { fetchImpl, asked };
}
const body = (answer: Recorded) => answer.body as Record<string, unknown>;

test('discovery reads the recorded Field Press answers for /mcp and /mcp/ alike: the resource and the issuer are kept verbatim, trailing slash included', async () => {
	for (const configured of [`${SERVER}/mcp`, `${SERVER}/mcp/`]) {
		const { fetchImpl, asked } = recordedServer();
		assert.deepEqual(await discover(configured, { fetchImpl }), {
			resource: `${SERVER}/mcp/`,
			issuer: `${SERVER}/`,
			authorizationEndpoint: `${SERVER}/mcp/authorize`,
			tokenEndpoint: `${SERVER}/mcp/token`,
			scopes: ['openid', 'profile', 'email', 'offline_access'],
			issRequired: true,
		} satisfies Discovery, configured);
		// The 401 names the metadata, so nothing is guessed.
		assert.deepEqual(asked, [`POST ${new URL(configured).pathname}`, `GET ${PRM}`, `GET ${AS}`]);
	}
});

test('without a pointer in the 401, the metadata is looked for at the well-known addresses: the path as given, its slash toggled, then the root; a redirect there means "not here"', async () => {
	const bare = (routes: Record<string, Recorded>) => {
		for (const key of ['POST /mcp', 'POST /mcp/']) routes[key].headers['www-authenticate'] = 'Bearer error="invalid_token"';
	};
	const { fetchImpl, asked } = recordedServer(bare);
	// As recorded, the address without the slash answers 307 to the one with it.
	const found = await discover(`${SERVER}/mcp`, { fetchImpl });
	assert.deepEqual(asked.slice(0, 3), ['POST /mcp', 'GET /.well-known/oauth-protected-resource/mcp', `GET ${PRM}`]);
	// No scope in the challenge: the metadata's scopes_supported.
	assert.deepEqual(found.scopes, ['openid', 'profile', 'email', 'offline_access']);

	// Only the root document exists, and it describes another resource.
	const rootOnly = recordedServer((routes) => {
		bare(routes);
		routes['GET /.well-known/oauth-protected-resource'] = routes[`GET ${PRM}`];
		delete routes[`GET ${PRM}`];
		delete routes['GET /.well-known/oauth-protected-resource/mcp'];
		body(routes['GET /.well-known/oauth-protected-resource']).resource = `${SERVER}/`;
	});
	await assert.rejects(discover(`${SERVER}/mcp/`, { fetchImpl: rootOnly.fetchImpl }), /names another resource/);
	assert.deepEqual(rootOnly.asked, ['POST /mcp/', `GET ${PRM}`, 'GET /.well-known/oauth-protected-resource/mcp', 'GET /.well-known/oauth-protected-resource']);

	// The authorization server's metadata at the OpenID address only.
	const oidc = recordedServer((routes) => delete routes[`GET ${AS}`]);
	assert.equal((await discover(`${SERVER}/mcp`, { fetchImpl: oidc.fetchImpl })).tokenEndpoint, `${SERVER}/mcp/token`);
	assert.equal(oidc.asked.at(-1), 'GET /.well-known/openid-configuration');
});

test('every discovery check stops the sign-in before anything is sent', async () => {
	const failing: Array<[string, (routes: Record<string, Recorded>) => void, RegExp]> = [
		['resource metadata named on another host', (r) => (r['POST /mcp'].headers['www-authenticate'] = 'Bearer resource_metadata="https://elsewhere.example/.well-known/oauth-protected-resource"'), /resource metadata is not on the Editorial MCP's host/],
		['no protected-resource metadata', (r) => { delete r[`GET ${PRM}`]; }, /publishes no protected-resource metadata/],
		['another resource', (r) => (body(r[`GET ${PRM}`]).resource = `${SERVER}/other/`), /names another resource/],
		['no authorization server on the MCP origin', (r) => (body(r[`GET ${PRM}`]).authorization_servers = ['https://login.example/']), /no authorization server on the Editorial MCP's host/],
		['no authorization-server metadata', (r) => { delete r[`GET ${AS}`]; delete r['GET /.well-known/openid-configuration']; }, /publishes no metadata/],
		// Field Press's issuer ends in "/": comparing origins would accept this.
		['issuer differs by a trailing slash', (r) => (body(r[`GET ${AS}`]).issuer = SERVER), /issuer does not match/],
		['no S256', (r) => (body(r[`GET ${AS}`]).code_challenge_methods_supported = ['plain']), /PKCE with S256/],
		['no client ID metadata documents', (r) => { delete body(r[`GET ${AS}`]).client_id_metadata_document_supported; }, /client ID metadata document/],
		['token endpoint elsewhere', (r) => (body(r[`GET ${AS}`]).token_endpoint = 'https://login.example/token'), /endpoint is not on the Editorial MCP's host/],
		['authorization endpoint elsewhere', (r) => (body(r[`GET ${AS}`]).authorization_endpoint = 'https://login.example/authorize'), /endpoint is not on the Editorial MCP's host/],
	];
	for (const [name, change, reason] of failing) {
		const { fetchImpl } = recordedServer(change);
		await assert.rejects(discover(`${SERVER}/mcp`, { fetchImpl }), (error: Error) => error instanceof SignInSetupError && reason.test(error.message) && /not set up as Spotlight expects/.test(error.message) && stopsTheNewsroomCase(error) && !(error instanceof EditorialCredentialError), name);
	}
	// A redirect from the MCP itself is a failure, not a place to look next.
	const moved = recordedServer((r) => (r['POST /mcp'] = { status: 307, headers: { location: 'https://elsewhere.example/mcp' }, body: '' }));
	await assert.rejects(discover(`${SERVER}/mcp`, { fetchImpl: moved.fetchImpl }), EditorialRefused);
	assert.deepEqual(moved.asked, ['POST /mcp']);
});

test('a challenge is read by its parameters, quoted or not', () => {
	assert.deepEqual(parseChallenge(FIXTURE.mcp_without_token['POST /mcp/'].headers['www-authenticate']), {
		scope: 'openid profile email offline_access',
		resource_metadata: `${SERVER}${PRM}`,
	});
	assert.equal(parseChallenge(FIXTURE.mcp_with_bad_token.headers['www-authenticate']).resource_metadata, `${SERVER}${PRM}`);
	assert.deepEqual(parseChallenge('bearer error=invalid_token, error_description="a \\"quoted\\" word"'), { error: 'invalid_token', error_description: 'a "quoted" word' });
	assert.deepEqual(parseChallenge('Basic realm="x"'), {});
	assert.deepEqual(parseChallenge(undefined), {});
});

test('a service that cannot be reached says what to change when the shell uses a proxy', async () => {
	const down = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
	const message = (env: Record<string, string>, nodeVersion = '24.4.1') => discover('https://newsroom.example/mcp', { fetchImpl: down, env, nodeVersion }).then(() => '', (error: Error) => {
		assert.ok(error instanceof EditorialError && !(error instanceof EditorialCredentialError));
		return error.message;
	});
	assert.match(await message({}), /could not be reached\. Nothing was sent\. Try again shortly/);
	// Node is not using the proxy: the variable is missing, or Node is too old for it.
	const unused = /Node is not using it: run the command as the case status gives it \(NODE_USE_ENV_PROXY=1 node harness\/pi\/src\/newsroom-submit\.ts \{CASE_DIR\}\) on Node 22\.21 or later, or run it outside the sandbox\. Nothing was sent/;
	assert.match(await message({ HTTPS_PROXY: 'http://localhost:3128' }), unused);
	assert.match(await message({ https_proxy: 'http://localhost:3128', NODE_USE_ENV_PROXY: '1' }, '22.19.0'), unused);
	// Node 23 never got the variable.
	assert.match(await message({ HTTPS_PROXY: 'http://localhost:3128', NODE_USE_ENV_PROXY: '1' }, '23.11.0'), unused);
	assert.match(await message({ HTTPS_PROXY: 'http://localhost:3128', NODE_USE_ENV_PROXY: 'true' }, '24.0.0'), /Allow newsroom\.example in the sandbox/);
	// Node uses it, so the proxy did not let the host through.
	assert.match(await message({ HTTPS_PROXY: 'http://localhost:3128', NODE_USE_ENV_PROXY: '1' }, '22.21.0'), /Allow newsroom\.example in the sandbox's network settings, or run the command outside the sandbox\. Nothing was sent/);
	assert.equal(unreachableMessage('https://newsroom.example/mcp', { ALL_PROXY: 'socks5://localhost:1' }, '24.0.0').includes('proxy'), true);
});

test('a plain-http Editorial MCP is never sent through a proxy: refused before anything is sent unless every NO_PROXY variable names the host as Node matches it', () => {
	const off = { execArgv: [] };
	const proxied = { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://localhost:3128' };
	const refused = (url: string, env: Record<string, string>, switches = off) => assert.throws(() => refusePlainHttpThroughProxy(url, env, switches), SignInSettingError, JSON.stringify([url, env, switches]));
	const allowed = (url: string, env: Record<string, string>, switches = off) => refusePlainHttpThroughProxy(url, env, switches);
	assert.throws(() => refusePlainHttpThroughProxy('http://127.0.0.1:8000/mcp', proxied, off), (error: Error) => error instanceof SignInSettingError && /Add 127\.0\.0\.1 to NO_PROXY/.test(error.message));
	refused('http://localhost:8000/mcp', { ...proxied, NO_PROXY: '127.0.0.1,.example.org' });
	refused('http://127.0.0.1:8000/mcp', { NODE_USE_ENV_PROXY: '1', http_proxy: 'http://localhost:3128' });
	// Covered by NO_PROXY, by name, with the port, or by "*"; entries split on commas or spaces.
	for (const noProxy of ['localhost,127.0.0.1,::1', 'localhost 127.0.0.1', '127.0.0.1:8000', '*']) allowed('http://127.0.0.1:8000/mcp', { ...proxied, NO_PROXY: noProxy });
	allowed('http://127.0.0.1:8000/mcp', { ...proxied, no_proxy: '127.0.0.1' });
	refused('http://127.0.0.1:8000/mcp', { ...proxied, NO_PROXY: '127.0.0.1:9000' });

	// (a) Node reads the lower-case variable first: one that leaves the host out wins over an upper-case one that names it.
	refused('http://127.0.0.1:8000/mcp', { ...proxied, NO_PROXY: '127.0.0.1', no_proxy: 'example.com' });
	refused('http://127.0.0.1:8000/mcp', { ...proxied, NO_PROXY: '127.0.0.1', no_proxy: '' });
	refused('http://127.0.0.1:8000/mcp', { ...proxied, NO_PROXY: 'example.com', no_proxy: '127.0.0.1' });
	allowed('http://127.0.0.1:8000/mcp', { ...proxied, NO_PROXY: '127.0.0.1', no_proxy: 'localhost,127.0.0.1' });
	// (b) Any non-empty value turns Node's proxy on, not only "1"; so does the flag.
	refused('http://127.0.0.1:8000/mcp', { NODE_USE_ENV_PROXY: 'true', HTTP_PROXY: 'http://localhost:3128' });
	refused('http://127.0.0.1:8000/mcp', { HTTP_PROXY: 'http://localhost:3128' }, { execArgv: ['--use-env-proxy'] });
	refused('http://127.0.0.1:8000/mcp', { HTTP_PROXY: 'http://localhost:3128', NODE_OPTIONS: '--max-old-space-size=4096 --use-env-proxy' });
	// (c) Node matches an IPv6 host with its brackets: a bare ::1 in NO_PROXY does not exempt http://[::1].
	refused('http://[::1]:8000/mcp', { ...proxied, NO_PROXY: 'localhost,127.0.0.1,::1' });
	refused('http://[::1]:8000/mcp', { ...proxied, no_proxy: '::1' });
	allowed('http://[::1]:8000/mcp', { ...proxied, NO_PROXY: '[::1]' });
	allowed('http://[::1]:8000/mcp', { ...proxied, NO_PROXY: '[::1]:8000' });

	// Node uses no proxy without the switch; no http proxy is named; and https stays TLS end to end through one.
	allowed('http://127.0.0.1:8000/mcp', { HTTP_PROXY: 'http://localhost:3128' });
	allowed('http://127.0.0.1:8000/mcp', { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://localhost:3128' });
	allowed('https://newsroom.example/mcp', { ...proxied, HTTPS_PROXY: 'http://localhost:3128' });
});

// ── PKCE, the authorization request, the client ID ───────────────────────────

test('the authorization request carries PKCE S256, the state, the resource and the redirect with its port', () => {
	const { verifier, challenge } = pkce();
	assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
	assert.equal(challenge, createHash('sha256').update(verifier).digest('base64url'));
	assert.notEqual(pkce().verifier, verifier);
	const discovery: Discovery = { resource: `${SERVER}/mcp/`, issuer: `${SERVER}/`, authorizationEndpoint: `${SERVER}/mcp/authorize`, tokenEndpoint: `${SERVER}/mcp/token`, scopes: ['openid', 'offline_access'], issRequired: true };
	const url = new URL(authorizationUrl(discovery, { clientId: FAKE_CLIENT_ID, redirectUri: 'http://127.0.0.1:47613/callback', state: 'the-state', challenge }));
	assert.equal(`${url.origin}${url.pathname}`, `${SERVER}/mcp/authorize`);
	assert.deepEqual(Object.fromEntries(url.searchParams), {
		response_type: 'code',
		client_id: FAKE_CLIENT_ID,
		redirect_uri: 'http://127.0.0.1:47613/callback',
		state: 'the-state',
		code_challenge: challenge,
		code_challenge_method: 'S256',
		resource: `${SERVER}/mcp/`,
		scope: 'openid offline_access',
	});
	assert.ok(!url.href.includes(verifier));
});

test('the client ID is an https address with a path', () => {
	assert.ok(validClientId('https://spotlight-service-staging.onrender.com/oauth/spotlight-harness.json'));
	for (const bad of ['', 'spotlight', 'http://newsroom.example/client.json', 'https://newsroom.example', 'https://newsroom.example/', 'https://user:pw@newsroom.example/c.json']) assert.ok(!validClientId(bad), bad);
});

// ── The loopback callback ────────────────────────────────────────────────────

function waiting(ports: number[], more: Partial<Parameters<typeof loopbackSignIn>[0]> = {}) {
	let shown: (address: string) => void = () => undefined;
	const address = new Promise<string>((done) => (shown = done));
	const result = loopbackSignIn({ ports, timeoutMs: 5_000, state: 'state-of-this-sign-in', issuer: `${SERVER}/`, issRequired: true, address: (redirectUri) => redirectUri, show: async (uri) => shown(uri), ...more });
	result.catch(() => undefined);
	return { address, result };
}
const get = async (url: string) => {
	const response = await fetch(url);
	return { status: response.status, text: await response.text(), headers: response.headers };
};

test('only a callback with this sign-in\'s state and the server\'s iss ends the wait; a stray or forged request gets a 400 and the sign-in still completes', async () => {
	const notes: string[] = [];
	const { address, result } = waiting(await freePorts(2), { note: (text) => notes.push(text) });
	const callback = await address;
	const iss = encodeURIComponent(`${SERVER}/`);
	const refused = [
		`${callback}?code=stolen&state=another-state&iss=${iss}`,
		// A denial forged by a web page: it cannot know the state.
		`${callback}?error=access_denied&state=guess&iss=${iss}`,
		`${callback}?code=c&state=state-of-this-sign-in&iss=${encodeURIComponent(SERVER)}`,
		`${callback}?error=access_denied&state=state-of-this-sign-in&iss=https%3A%2F%2Felsewhere.example%2F`,
		// The server says its callbacks carry iss, so one without is not its.
		`${callback}?code=c&state=state-of-this-sign-in`,
		`${callback}?state=state-of-this-sign-in&iss=${iss}`,
		`${callback}?code=c&state=state-of-this-sign-in&state=state-of-this-sign-in&iss=${iss}`,
		`${callback.replace('/callback', '/other')}?code=c&state=state-of-this-sign-in&iss=${iss}`,
	];
	for (const forged of refused) {
		const answer = await get(forged);
		assert.equal(answer.status, 400, forged);
		assert.equal(answer.text, 'This is not a Spotlight sign-in.\n');
	}
	// The callbacks with the right state and another (or no) issuer are said once, with nothing from the request.
	assert.deepEqual(notes, ['a sign-in callback with an unexpected issuer was ignored; still waiting for the newsroom sign-in.']);
	const page = get(`${callback}?code=the-real-code&state=state-of-this-sign-in&iss=${iss}&x=<script>`);
	const received = await result;
	assert.deepEqual([received.code, received.redirectUri], ['the-real-code', callback]);
	// The tab is answered once the code was exchanged, with a fixed text.
	received.finish(true);
	const landed = await page;
	assert.deepEqual([landed.status, landed.text], [200, 'Signed in. You can close this tab.\n']);
	assert.deepEqual([landed.headers.get('content-type'), landed.headers.get('cache-control'), landed.headers.get('referrer-policy')], ['text/plain; charset=utf-8', 'no-store', 'no-referrer']);
	await assert.rejects(fetch(callback), 'the listener is closed');
});

test('a server that does not promise iss is accepted without it, and still checked when it sends one', async () => {
	const { address, result } = waiting(await freePorts(1), { issRequired: false });
	const callback = await address;
	assert.equal((await get(`${callback}?code=c&state=state-of-this-sign-in&iss=https%3A%2F%2Felsewhere.example%2F`)).status, 400);
	const page = get(`${callback}?code=c&state=state-of-this-sign-in`);
	(await result).finish(false);
	assert.equal((await page).text, 'The sign-in did not complete. You can close this tab and return to Spotlight.\n');
});

test('a denial, a busy port and a sign-in nobody completes each stop with their own message', async () => {
	const [first, second] = await freePorts(2);
	const denied = waiting([first, second]);
	const page = await get(`${await denied.address}?error=access_denied&state=state-of-this-sign-in&iss=${encodeURIComponent(`${SERVER}/`)}`);
	assert.equal(page.text, 'The sign-in did not complete. You can close this tab and return to Spotlight.\n');
	await assert.rejects(denied.result, (error: Error) => error instanceof SignInError && /refused the sign-in.*an earlier Deny was remembered: clear the newsroom site's cookies/.test(error.message));

	// The first port is taken: the fallback; both taken: a stop.
	const squatter = createServer();
	await new Promise<void>((done) => squatter.listen(first, '127.0.0.1', done));
	const fallback = waiting([first, second], { timeoutMs: 150 });
	assert.equal(await fallback.address, `http://127.0.0.1:${second}/callback`);
	await assert.rejects(waiting([first, second]).result, (error: Error) => error instanceof SignInError && new RegExp(`ports ${first} and ${second} on this computer are in use`).test(error.message));
	// Nobody signs in on the fallback.
	await assert.rejects(fallback.result, (error: Error) => error instanceof SignInError && /nobody completed the newsroom sign-in within 0 seconds.*could not load Spotlight's client document/.test(error.message));
	await new Promise((done) => squatter.close(done));
});

// ── The store's lock ─────────────────────────────────────────────────────────

const lockRecord = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as { pid: number; started_at: string; id: string };
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

test('the store lock is held by one run at a time, taken over from a dead or stale holder, and released only by its owner', async (t) => {
	const path = join(await scratch(t), 'store.lock');
	const held = await acquireStoreLock(path);
	assert.ok(typeof held !== 'string');
	assert.equal(lockRecord(path).pid, process.pid);
	// Held by a live run: another waits, then gives up.
	assert.equal(await acquireStoreLock(path, { waitMs: 120, pollMs: 20 }), 'busy');
	held.release();
	assert.ok(!existsSync(path));

	// A dead holder's lock is taken over.
	writeFileSync(path, JSON.stringify({ pid: deadPid(), started_at: new Date().toISOString(), id: 'dead' }));
	const afterDead = await acquireStoreLock(path, { waitMs: 500, pollMs: 20 });
	assert.ok(typeof afterDead !== 'string');
	afterDead.release();

	// A record without a valid time cannot be judged by age: held while young, taken over after.
	writeFileSync(path, JSON.stringify({ pid: process.pid, id: 'no-time' }));
	assert.equal(await acquireStoreLock(path, { waitMs: 60, pollMs: 20 }), 'busy');
	const longAgo = new Date(Date.now() - 60_000);
	utimesSync(path, longAgo, longAgo);
	const afterInvalid = await acquireStoreLock(path, { waitMs: 500, pollMs: 20 });
	assert.ok(typeof afterInvalid !== 'string');
	afterInvalid.release();

	// So is a record older than the staleness, whoever holds it (a suspended run).
	writeFileSync(path, JSON.stringify({ pid: process.pid, started_at: new Date(Date.now() - 181_000).toISOString(), id: 'asleep' }));
	const afterStale = await acquireStoreLock(path, { waitMs: 500, pollMs: 20 });
	assert.ok(typeof afterStale !== 'string');
	// The lock was taken over from this holder meanwhile: its release leaves the new record.
	writeFileSync(path, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString(), id: 'the-new-holder' }));
	afterStale.release();
	assert.equal(lockRecord(path).id, 'the-new-holder');
	assert.deepEqual((await import('node:fs')).readdirSync(join(path, '..')), ['store.lock'], 'no temporary or sidelined file is left');
});

test('a take-over checks that what it moved aside is the record it judged stale, and puts a faster run\'s fresh lock back', async (t) => {
	const path = join(await scratch(t), 'store.lock');
	writeFileSync(path, JSON.stringify({ pid: deadPid(), started_at: new Date().toISOString(), id: 'dead' }));
	const fs = await import('node:fs');
	let raced = false;
	const outcome = await acquireStoreLock(path, {
		waitMs: 150,
		pollMs: 20,
		fs: {
			// Between the judgement and the rename, a faster run takes the lock over.
			renameSync: (from, to) => {
				if (!raced) {
					raced = true;
					writeFileSync(path, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString(), id: 'the-faster-run' }));
				}
				fs.renameSync(from, to);
			},
		},
	});
	assert.equal(outcome, 'busy');
	assert.equal(lockRecord(path).id, 'the-faster-run');
});

test('a lock that cannot be written means a read-only store: its folder, its record, the link and the take-over rename', async (t) => {
	const dir = await scratch(t);
	const denied = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
	// The parent folder cannot be created (~/Library/Caches/Spotlight in a sandboxed shell).
	assert.equal(await acquireStoreLock(join(dir, 'a', 'store.lock'), { fs: { mkdirSync: denied('EPERM') } }), 'unwritable');
	assert.equal(await acquireStoreLock(join(dir, 'a', 'store.lock'), { fs: { writeFileSync: denied('EACCES') } }), 'unwritable');
	assert.equal(await acquireStoreLock(join(dir, 'a', 'store.lock'), { fs: { linkSync: denied('EPERM') } }), 'unwritable');
	// The lock exists, stale, and the rename that would take it over is denied.
	const path = join(dir, 'store.lock');
	const stale = JSON.stringify({ pid: deadPid(), started_at: new Date().toISOString(), id: 'dead' });
	writeFileSync(path, stale);
	assert.equal(await acquireStoreLock(path, { fs: { renameSync: denied('EPERM') } }), 'unwritable');
	assert.equal(readFileSync(path, 'utf8'), stale);
	// Any other failure is a fault, not a read-only store.
	await assert.rejects(acquireStoreLock(join(dir, 'b', 'store.lock'), { fs: { mkdirSync: denied('ENOSPC') } }), /ENOSPC/);

	// For real: a folder this user may not write in.
	if (process.getuid?.() !== 0 && process.platform !== 'win32') {
		const locked = join(dir, 'locked');
		mkdirSync(locked, { mode: 0o500 });
		try {
			assert.equal(await acquireStoreLock(join(locked, 'Spotlight', 'editorial-auth.lock')), 'unwritable');
			assert.equal(await acquireStoreLock(join(locked, 'editorial-auth.lock')), 'unwritable');
		} finally {
			chmodSync(locked, 0o700);
		}
	}
});

// ── PersistentStore ──────────────────────────────────────────────────────────

test('the persistent store works under its lock, probes first, and writes only while the item still holds what the run read', async (t) => {
	const file = join(await scratch(t), 'store.json');
	const backend = new FileBackend(file);
	const store = new PersistentStore(backend, { pollMs: 20 });
	const other = new FileBackend(file);

	const saved = await store.transact('aa', async (stored, ops) => {
		assert.equal(stored, undefined);
		assert.equal(lockRecord(backend.lockPath).pid, process.pid, 'the lock is held for the whole work');
		return ops.save('token-1');
	});
	assert.deepEqual(saved, { value: 'saved' });
	assert.ok(!existsSync(backend.lockPath));

	// Another run rotated the token between this run's read and its write.
	const outcomes = await store.transact('aa', async (stored, ops) => {
		assert.equal(stored, 'token-1');
		await other.set('aa', 'token-of-another-run');
		return [await ops.save('token-2'), await ops.remove()];
	});
	assert.deepEqual(outcomes, { value: ['changed', 'changed'] });
	assert.equal(await other.get('aa'), 'token-of-another-run');

	// A save moves what the run holds, so a later delete in the same work goes ahead.
	assert.deepEqual(await store.transact('aa', async (_stored, ops) => [await ops.save('token-3'), await ops.remove()]), { value: ['saved', 'saved'] });
	assert.equal(await other.get('aa'), undefined);

	// The work's failure releases the lock.
	await assert.rejects(store.transact('aa', async () => { throw new Error('the token endpoint is down'); }), /down/);
	assert.ok(!existsSync(backend.lockPath));
});

test('a store that fails its probe, or whose lock is busy, is read-only from then on, and its token is neither read nor written', async (t) => {
	const dir = await scratch(t);
	const file = join(dir, 'store.json');
	await new FileBackend(file).set('aa', 'the-stored-token');
	let reads = 0;
	const sandboxed = new FileBackend(file, { readOnly: true });
	const counted = { lockPath: sandboxed.lockPath, probe: () => sandboxed.probe(), set: (a: string, v: string) => sandboxed.set(a, v), delete: (a: string) => sandboxed.delete(a), get: (a: string) => ((reads += 1), sandboxed.get(a)) };
	const store = new PersistentStore(counted, { pollMs: 20 });
	const never = async () => assert.fail('the work must not run');
	assert.deepEqual(await store.transact('aa', never), { readOnly: 'unwritable' });
	assert.deepEqual(await store.transact('aa', never), { readOnly: 'unwritable' });
	assert.equal(reads, 0);
	assert.ok(!existsSync(sandboxed.lockPath));

	// Another run holds the lock for the whole wait.
	const busyFile = join(dir, 'busy.json');
	const busy = new PersistentStore(new FileBackend(busyFile), { waitMs: 100, pollMs: 20 });
	writeFileSync(`${busyFile}.lock`, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString(), id: 'another-run' }));
	assert.deepEqual(await busy.transact('aa', never), { readOnly: 'busy' });
	await rm(`${busyFile}.lock`);
	assert.deepEqual(await busy.transact('aa', never), { readOnly: 'busy' }, 'read-only for the rest of the run');

	// A write that fails after a good probe reports it and turns the store read-only.
	const failing = new FileBackend(join(dir, 'failing.json'));
	const breaks = new PersistentStore({ lockPath: failing.lockPath, probe: async () => true, get: (a) => failing.get(a), delete: (a) => failing.delete(a), set: async () => { throw new Error('keychain locked'); } }, { pollMs: 20 });
	assert.deepEqual(await breaks.transact('aa', (_stored, ops) => ops.save('token-1')), { value: 'failed' });
	assert.deepEqual(await breaks.transact('aa', never), { readOnly: 'unwritable' });

	assert.deepEqual(await new MemoryStore().transact(), { readOnly: 'memory' });
});

// ── The keychain backend, without a keychain ─────────────────────────────────

test('a keychain command is one line that cannot carry a second command: hex account, strict token characters, a length limit, quoted words', () => {
	const account = storeAccount(`${SERVER}/mcp/`, FAKE_CLIENT_ID);
	assert.match(account, /^[0-9a-f]{64}$/);
	assert.notEqual(account, storeAccount(`${SERVER}/mcp/`, 'https://other.example/client.json'));
	assert.notEqual(account, storeAccount(`${SERVER}/other/`, FAKE_CLIENT_ID));
	const item = { service: KEYCHAIN_SERVICE, account };
	assert.equal(keychainCommand('find', item), `find-generic-password -s "Spotlight Editorial MCP" -a "${account}" -w\n`);
	assert.equal(keychainCommand('delete', { ...item, keychain: '/tmp/a b/test.keychain-db' }), `delete-generic-password -s "Spotlight Editorial MCP" -a "${account}" "/tmp/a b/test.keychain-db"\n`);
	const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.abc-DEF_123~+/=';
	assert.equal(keychainCommand('add', { ...item, token }), `add-generic-password -U -s "Spotlight Editorial MCP" -a "${account}" -w "${token}"\n`);

	for (const bad of ['', 'two words', 'quote"d', 'back\\slash', 'new\nline', 'semi;colon', 'dollar$', 'ünïcode', 'x'.repeat(MAX_STORED_TOKEN_BYTES + 1)]) {
		assert.throws(() => keychainCommand('add', { ...item, token: bad }), /cannot be stored in the keychain safely/, JSON.stringify(bad.slice(0, 20)));
	}
	assert.throws(() => keychainCommand('add', item), /cannot be stored/);
	for (const bad of ['', 'not-hex', `${account}"`, 'AB12', 'a'.repeat(65)]) assert.throws(() => keychainCommand('find', { ...item, account: bad }), /hex digest/);
	for (const bad of ['relative/path', '/with"quote', '/with\\backslash', '/with\nnewline', `/${'p'.repeat(1001)}`]) assert.throws(() => keychainCommand('find', { ...item, keychain: bad }), /keychain path/);
	// The longest line stays under one read of `security -i` (about 4 KB).
	const longest = keychainCommand('add', { ...item, token: 'x'.repeat(MAX_STORED_TOKEN_BYTES), keychain: `/${'p'.repeat(999)}` });
	assert.ok(Buffer.byteLength(longest) < 3500, String(longest.length));
	assert.equal(longest.split('\n').length, 2);
});

// A stand-in for /usr/bin/security: `answer` gets the command line from stdin.
function fakeSecurity(answer: (command: string) => { status: number; stdout?: string } | 'hang') {
	const runs: Array<{ file: string; args: string[]; command: string; options: { env?: Record<string, string> } }> = [];
	const spawn = ((file: string, args: string[], options: { env?: Record<string, string> }) => {
		const child = new EventEmitter() as EventEmitter & { stdin: EventEmitter & { end(text: string): void }; stdout: EventEmitter; kill(): void };
		child.stdout = new EventEmitter();
		child.kill = () => child.emit('close', null);
		child.stdin = Object.assign(new EventEmitter(), {
			end: (command: string) => {
				runs.push({ file, args, command, options });
				const result = answer(command);
				if (result === 'hang') return;
				setImmediate(() => {
					if (result.stdout) child.stdout.emit('data', result.stdout);
					child.emit('close', result.status);
				});
			},
		});
		return child;
	}) as unknown as NonNullable<ConstructorParameters<typeof KeychainBackend>[0]>['spawn'];
	return { spawn, runs };
}

test('the keychain backend passes every secret on stdin, reads the exit status, confirms a write by reading it back, and treats a locked keychain or a timeout as not writable', async () => {
	const items = new Map<string, string>();
	const key = (command: string) => /-s "([^"]+)" -a "([^"]+)"/.exec(command)!.slice(1).join('|');
	const working = fakeSecurity((command) => {
		if (command.startsWith('find-')) return items.has(key(command)) ? { status: 0, stdout: `${items.get(key(command))}\n` } : { status: 44 };
		if (command.startsWith('add-')) return items.set(key(command), /-w "([^"]+)"/.exec(command)![1]), { status: 0 };
		return items.delete(key(command)) ? { status: 0, stdout: 'keychain: "x"\nattributes: ...\n' } : { status: 44 };
	});
	const backend = new KeychainBackend({ spawn: working.spawn, home: '/Users/member' });
	assert.equal(backend.lockPath, '/Users/member/Library/Caches/Spotlight/editorial-auth.lock');
	assert.equal(new KeychainBackend({ keychain: '/tmp/throwaway.keychain-db' }).lockPath, '/tmp/throwaway.keychain-db.lock');
	const account = storeAccount('r', 'c');
	assert.equal(await backend.get(account), undefined);
	await backend.set(account, 'refresh-token-1');
	assert.equal(await backend.get(account), 'refresh-token-1');
	// The probe uses its own item and leaves the token's alone.
	assert.equal(await backend.probe(), true);
	assert.deepEqual([...items.keys()], [`${KEYCHAIN_SERVICE}|${account}`]);
	// A run interrupted between the probe's write and its delete leaves one
	// item under a fixed account; later probes overwrite and delete it, so
	// nothing accumulates.
	const leftover = `${KEYCHAIN_PROBE_SERVICE}|${KEYCHAIN_PROBE_ACCOUNT}`;
	const interrupted = fakeSecurity((command) => {
		if (command.startsWith('delete-')) return 'hang';
		if (command.startsWith('find-')) return items.has(key(command)) ? { status: 0, stdout: `${items.get(key(command))}\n` } : { status: 44 };
		return items.set(key(command), /-w "([^"]+)"/.exec(command)![1]), { status: 0 };
	});
	assert.equal(await new KeychainBackend({ spawn: interrupted.spawn, timeoutMs: 40 }).probe(), false);
	assert.equal(await new KeychainBackend({ spawn: interrupted.spawn, timeoutMs: 40 }).probe(), false);
	assert.deepEqual([...items.keys()].filter((name) => name.startsWith(KEYCHAIN_PROBE_SERVICE)), [leftover], 'two interrupted probes leave one item');
	assert.equal(await backend.probe(), true);
	assert.deepEqual([...items.keys()], [`${KEYCHAIN_SERVICE}|${account}`], 'the next probe removes the leftover');
	await backend.delete(account);
	await backend.delete(account);
	assert.equal(items.size, 0);
	for (const run of working.runs) {
		assert.deepEqual([run.file, run.args], ['/usr/bin/security', ['-i']], 'the command is never an argument');
		assert.ok(!JSON.stringify(run.options.env).includes('refresh-token-1'));
		assert.equal(run.command.split('\n').length, 2, 'one command per process');
	}
	await assert.rejects(backend.set(account, 'has space'), /cannot be stored/);

	// A locked keychain (errSecInteractionNotAllowed): unreadable and unwritable, never "absent".
	const locked = new KeychainBackend({ spawn: fakeSecurity(() => ({ status: 36 })).spawn });
	await assert.rejects(locked.get(account), /could not be read/);
	await assert.rejects(locked.set(account, 'refresh-token-1'), /could not be written/);
	assert.equal(await locked.probe(), false);
	// `security` exits 0 but the item does not hold the value: the read-back catches it.
	const lying = new KeychainBackend({ spawn: fakeSecurity((command) => (command.startsWith('find-') ? { status: 0, stdout: 'something-else\n' } : { status: 0 })).spawn });
	await assert.rejects(lying.set(account, 'refresh-token-1'), /could not be written/);
	// Its output is never part of a message.
	const noisy = new KeychainBackend({ spawn: fakeSecurity(() => ({ status: 1, stdout: 'secret-looking-output' })).spawn });
	await assert.rejects(noisy.get(account), (error: Error) => !error.message.includes('secret-looking-output'));
	const hanging = new KeychainBackend({ spawn: fakeSecurity(() => 'hang').spawn, timeoutMs: 40 });
	assert.equal(await hanging.probe(), false);
});

test('the default store is the keychain on macOS and memory elsewhere; a plain-http Editorial MCP never gets a stored sign-in', async () => {
	const https = 'https://newsroom.example/mcp';
	const mac = defaultTokenStore(https, 'darwin', { home: '/Users/member' });
	assert.ok(mac instanceof PersistentStore && mac.backend instanceof KeychainBackend);
	assert.equal(mac.backend.lockPath, '/Users/member/Library/Caches/Spotlight/editorial-auth.lock');
	assert.ok(defaultTokenStore(https, 'linux') instanceof MemoryStore);
	assert.ok(defaultTokenStore(https, 'win32') instanceof MemoryStore);
	// A refresh token from a loopback development server would later go to whatever owns that port.
	const loopback = defaultTokenStore('http://127.0.0.1:8000/mcp', 'darwin');
	assert.ok(loopback instanceof MemoryStore);
	assert.deepEqual(await loopback.transact(), { readOnly: 'plain-http' });
});

// ── OAuthSession against the fake service ────────────────────────────────────

type Signing = {
	fake: FakeEditorial;
	session: OAuthSession;
	client: EditorialClient;
	warnings: string[];
	shown: string[];
	// The texts the browser tab got, one per sign-in.
	pages: Array<Promise<string>>;
	advance(seconds: number): void;
};

async function signing(t: TestContext, oauth: FakeOAuthOptions = {}, more: { store?: TokenStore; fake?: FakeEditorial; fetchImpl?: typeof fetch; ports?: number[] } = {}): Promise<Signing> {
	const fake = more.fake ?? (await startFakeEditorial({ oauth }));
	if (!more.fake) t.after(() => fake.close());
	let now = Date.now();
	const warnings: string[] = [];
	const shown: string[] = [];
	const pages: Array<Promise<string>> = [];
	const session = new OAuthSession({
		url: fake.url,
		clientId: FAKE_CLIENT_ID,
		store: more.store ?? new MemoryStore(),
		ports: more.ports ?? (await freePorts(2)),
		signInTimeoutMs: 5_000,
		fetchImpl: more.fetchImpl,
		clock: () => now,
		env: {},
		warn: (text) => warnings.push(text),
		// The member's browser: it follows the printed address.
		say: (line) => {
			assert.ok(line.startsWith(SIGN_IN_URL_PREFIX));
			shown.push(line.slice(SIGN_IN_URL_PREFIX.length));
			pages.push(followSignIn(shown.at(-1)!).then((page) => page.text));
		},
	});
	const client = new EditorialClient({ url: fake.url, tokenSource: session, origins: [new URL(fake.url).origin] });
	return { fake, session, client, warnings, shown, pages, advance: (seconds) => (now += seconds * 1000) };
}
const fileStore = async (t: TestContext, options: { readOnly?: boolean } = {}) => {
	const file = join(await scratch(t), 'store.json');
	const account = (fake: FakeEditorial) => storeAccount(fake.oauth!.resource, FAKE_CLIENT_ID);
	return { file, account, backend: new FileBackend(file), store: new PersistentStore(new FileBackend(file, options), { pollMs: 20, waitMs: 2_000 }) };
};
const unredacted = (run: Signing) => run.fake.oauth!.secrets.filter((secret) => run.session.redactor.redact(secret) !== '[redacted]');
const stopsWithExit5 = (pattern: RegExp) => (error: Error) => error instanceof EditorialError && !(error instanceof EditorialCredentialError) && pattern.test(error.message);

test('with no sign-in the session signs in once through the browser, and the MCP accepts its token; every secret it handled is redacted', async (t) => {
	const run = await signing(t);
	const answer = await run.client.call('search_knowledge', { query: 'Acme' });
	assert.match(JSON.stringify(answer), /Prior reporting on Acme/);
	assert.equal(run.shown.length, 1);
	const asked = new URL(run.shown[0]);
	assert.equal(asked.searchParams.get('resource'), run.fake.oauth!.resource);
	assert.match(asked.searchParams.get('redirect_uri') ?? '', /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
	assert.equal(await run.pages[0], 'Signed in. You can close this tab.\n');
	assert.deepEqual(run.fake.oauth!.grants, ['authorization_code']);
	assert.ok(run.fake.oauth!.secrets.length >= 3);
	assert.deepEqual(unredacted(run), []);
	// Linux, Windows: the sign-in lasts for the run, and the member is told.
	assert.deepEqual(run.warnings.map((text) => /kept only on macOS/.test(text)), [true]);
	// Nothing went out without a token except the discovery request.
	assert.deepEqual(run.fake.requests.filter((request) => !request.authorization).map((request) => request.method), ['unauthenticated']);
});

test('the access token is refreshed ahead of expiry, by min(60 s, half its lifetime), and the refresh token rotates in the store', async (t) => {
	const { store, backend, account } = await fileStore(t);
	const run = await signing(t, { expiresIn: 300 }, { store });
	const first = await run.session.token();
	const stored = await backend.get(account(run.fake));
	assert.ok(stored && run.fake.oauth!.accepts(stored), 'the sign-in is stored');
	run.advance(239);
	assert.equal(await run.session.token(), first);
	run.advance(2);
	const second = await run.session.token();
	assert.notEqual(second, first);
	assert.deepEqual(run.fake.oauth!.grants, ['authorization_code', 'refresh_token']);
	const rotated = await backend.get(account(run.fake));
	assert.ok(rotated && rotated !== stored && run.fake.oauth!.accepts(rotated) && !run.fake.oauth!.accepts(stored));
	assert.equal(run.shown.length, 1, 'no second browser sign-in');
	assert.deepEqual(run.warnings, []);
	assert.deepEqual(unredacted(run), []);

	// A short lifetime: half of it.
	const short = await signing(t, { expiresIn: 10 });
	const early = await short.session.token();
	short.advance(4);
	assert.equal(await short.session.token(), early);
	short.advance(2);
	assert.notEqual(await short.session.token(), early);
});

test('without expires_in nothing is refreshed ahead; a 401 for a token the client thinks valid is refreshed once and the call goes on', async (t) => {
	const run = await signing(t, { expiresIn: null });
	const first = await run.session.token();
	run.advance(24 * 3600);
	assert.equal(await run.session.token(), first);
	// Server-side expiry.
	run.fake.oauth!.expireAccessTokens();
	await run.client.call('search_knowledge', { query: 'x' });
	assert.deepEqual(run.fake.oauth!.grants, ['authorization_code', 'refresh_token']);
	assert.equal(run.shown.length, 1);
	// A late 401 for the token already replaced does not refresh again.
	assert.equal(await run.session.renew(first), await run.session.token());
	assert.equal(run.fake.oauth!.grants.length, 2);
});

test('a later run uses the stored sign-in and opens no browser; a dead one (invalid_grant) is deleted and costs one sign-in, and a second loss in the run stops it', async (t) => {
	const { store, backend, account } = await fileStore(t);
	const earlier = await signing(t, {}, { store });
	await earlier.session.token();
	const kept = (await backend.get(account(earlier.fake)))!;
	const later = await signing(t, {}, { store, fake: earlier.fake });
	await later.client.call('search_knowledge', { query: 'x' });
	assert.equal(later.shown.length, 0);
	// The token read from the store and the one it rotated to are both redacted.
	assert.equal(later.session.redactor.redact(`${kept} ${await backend.get(account(earlier.fake))}`), '[redacted] [redacted]');
	assert.deepEqual(later.fake.oauth!.grants, ['authorization_code', 'refresh_token']);

	// Revoked (or expired, or already rotated).
	earlier.fake.oauth!.revokeRefreshTokens();
	const recovering = await signing(t, {}, { store, fake: earlier.fake });
	await recovering.session.token();
	assert.equal(recovering.shown.length, 1);
	const renewed = await backend.get(account(earlier.fake));
	assert.ok(renewed && earlier.fake.oauth!.accepts(renewed), 'the new sign-in replaced the dead one');
	// Lost again in the same run: no second recovery.
	earlier.fake.oauth!.revokeRefreshTokens();
	recovering.advance(400);
	await assert.rejects(recovering.session.token(), (error: Error) => error instanceof SignInError && /lost twice in one run/.test(error.message));
	assert.equal(recovering.shown.length, 1);
	assert.equal(await backend.get(account(earlier.fake)), undefined, 'the dead token was deleted');
});

test('invalid_client, a failing service and an unreadable token answer keep the stored sign-in and stop the run as a service fault, naming only the error code', async (t) => {
	const { store, backend, account } = await fileStore(t);
	const fake = await startFakeEditorial({ oauth: {} });
	t.after(() => fake.close());
	const kept = fake.oauth!.issueRefreshToken();
	await backend.set(account(fake), kept);
	const attempt = async (pattern: RegExp, fetchImpl?: typeof fetch) => {
		const run = await signing(t, {}, { store, fake, fetchImpl });
		await assert.rejects(run.session.token(), (error: Error) => stopsWithExit5(pattern)(error) && !fake.oauth!.secrets.some((secret) => error.message.includes(secret)));
		assert.equal(run.shown.length, 0);
		assert.equal(await backend.get(account(fake)), kept);
	};
	fake.oauth!.set({ tokenFailure: 'invalid_client' });
	await attempt(/rejected Spotlight's client ID\. Check SPOTLIGHT_EDITORIAL_MCP_CLIENT_ID, or try again shortly/);
	fake.oauth!.set({ tokenFailure: 'unavailable' });
	await attempt(/sign-in service answered HTTP 503.*try again shortly/);
	fake.oauth!.set({ tokenFailure: undefined });
	const answering = (status: number, text: string) => (async (input: string | URL | Request, init?: RequestInit) => (String(input).endsWith('/mcp/token') ? new Response(text, { status }) : fetch(input, init))) as typeof fetch;
	await attempt(/answered with an error \(temporarily_unavailable\)/, answering(400, '{"error":"temporarily_unavailable","error_description":"refresh-token-in-a-body"}'));
	await attempt(/answered with an error \(unreadable_error\)/, answering(400, '{"error":"<b>not a code</b>"}'));
	await attempt(/\(unreadable_token_answer\)/, answering(200, 'not json'));
	await attempt(/\(unreadable_token_answer\)/, answering(200, '{"access_token":"fake-access-token-000","token_type":"mac"}'));
	await attempt(/could not be reached/, (async (input: string | URL | Request, init?: RequestInit) => { if (String(input).endsWith('/mcp/token')) throw new TypeError('fetch failed'); return fetch(input, init); }) as typeof fetch);
	await attempt(/answered with a redirect/, answering(307, ''));
	assert.ok(fake.oauth!.accepts(kept), 'the stored token was never spent');

	// token_type is Bearer in any case.
	const lower = await signing(t, { tokenType: 'bearer' });
	await lower.client.call('search_knowledge', { query: 'x' });
});

test('a denied sign-in and a code the service does not accept stop with exit-4 errors and store nothing', async (t) => {
	const { store, backend, account } = await fileStore(t);
	for (const consent of ['deny', 'silent-deny'] as const) {
		const denied = await signing(t, { consent }, { store });
		await assert.rejects(denied.session.token(), (error: Error) => error instanceof SignInError && /refused the sign-in.*clear the newsroom site's cookies in that browser/.test(error.message));
		assert.equal(await backend.get(account(denied.fake)), undefined);
		assert.deepEqual(denied.fake.oauth!.grants, []);
	}
	// A PKCE mismatch at the code exchange: invalid_grant, as recorded.
	const tampering = (async (input: string | URL | Request, init?: RequestInit) =>
		fetch(input, String(input).endsWith('/mcp/token') ? { ...init, body: String(init?.body).replace(/code_verifier=[^&]+/, 'code_verifier=another-verifier') } : init)) as typeof fetch;
	const mismatched = await signing(t, {}, { store, fetchImpl: tampering });
	await assert.rejects(mismatched.session.token(), (error: Error) => error instanceof SignInError && /did not complete \(the code was not accepted\)\. Nothing was sent; run this again/.test(error.message));
	assert.equal(await mismatched.pages[0], 'The sign-in did not complete. You can close this tab and return to Spotlight.\n');
	assert.equal(await backend.get(account(mismatched.fake)), undefined);
});

test('a sign-in the service will not renew is held in memory with a warning; when it expires the run signs in once more, then stops', async (t) => {
	const { store, backend, account } = await fileStore(t);
	const run = await signing(t, { noRefreshToken: true, expiresIn: 300 }, { store });
	await run.session.token();
	assert.deepEqual(run.warnings.map((text) => /cannot be renewed/.test(text)), [true]);
	assert.equal(await backend.get(account(run.fake)), undefined);
	run.advance(400);
	await run.session.token();
	assert.equal(run.shown.length, 2);
	run.advance(400);
	await assert.rejects(run.session.token(), SignInError);
	assert.deepEqual(run.fake.oauth!.grants, ['authorization_code', 'authorization_code']);
});

test('a read-only store (a sandboxed shell) is neither read nor written: the run signs in into memory, refreshes there, and the stored sign-in stays valid', async (t) => {
	const { store, backend, account } = await fileStore(t, { readOnly: true });
	const fake = await startFakeEditorial({ oauth: { expiresIn: 300 } });
	t.after(() => fake.close());
	const stored = fake.oauth!.issueRefreshToken();
	await backend.set(account(fake), stored);
	const run = await signing(t, {}, { store, fake });
	await run.client.call('search_knowledge', { query: 'x' });
	assert.equal(run.shown.length, 1);
	assert.deepEqual(run.warnings.map((text) => /cannot keep the newsroom sign-in.*outside the sandbox/.test(text)), [true]);
	run.advance(400);
	await run.session.token();
	assert.deepEqual(fake.oauth!.grants, ['authorization_code', 'refresh_token']);
	assert.equal(await backend.get(account(fake)), stored);
	assert.ok(fake.oauth!.accepts(stored), 'the run never spent the stored token');
	assert.deepEqual(run.warnings.length, 1);
});

test('a store whose lock another run holds for the whole wait is left alone: the run signs in into memory and says why', async (t) => {
	const dir = await scratch(t);
	const file = join(dir, 'store.json');
	const fake = await startFakeEditorial({ oauth: {} });
	t.after(() => fake.close());
	const stored = fake.oauth!.issueRefreshToken();
	await new FileBackend(file).set(storeAccount(fake.oauth!.resource, FAKE_CLIENT_ID), stored);
	writeFileSync(`${file}.lock`, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString(), id: 'another-run' }));
	const run = await signing(t, {}, { fake, store: new PersistentStore(new FileBackend(file), { waitMs: 100, pollMs: 20 }) });
	await run.session.token();
	assert.equal(run.shown.length, 1);
	assert.deepEqual(run.warnings.map((text) => /another run is using the stored newsroom sign-in/.test(text)), [true]);
	assert.ok(fake.oauth!.accepts(stored));
});

test('a stored sign-in that changed while this run refreshed it is not overwritten; two runs that both find none each sign in and the second keeps its own in memory', async (t) => {
	const { store, backend, account, file } = await fileStore(t);
	const fake = await startFakeEditorial({ oauth: { expiresIn: 300 } });
	t.after(() => fake.close());
	await backend.set(account(fake), fake.oauth!.issueRefreshToken());
	// A run that took the lock over writes while this one's refresh is in flight.
	const intruding = (async (input: string | URL | Request, init?: RequestInit) => {
		if (String(input).endsWith('/mcp/token')) await backend.set(account(fake), 'token-of-the-run-that-took-over');
		return fetch(input, init);
	}) as typeof fetch;
	const run = await signing(t, {}, { store, fake, fetchImpl: intruding });
	await run.client.call('search_knowledge', { query: 'x' });
	assert.equal(await backend.get(account(fake)), 'token-of-the-run-that-took-over');
	assert.deepEqual(run.warnings.map((text) => /changed while this run was using it/.test(text)), [true]);
	// It goes on with its own token, in memory, without the store.
	run.advance(400);
	await run.session.token();
	assert.equal(await backend.get(account(fake)), 'token-of-the-run-that-took-over');
	assert.equal(run.shown.length, 0);

	// Two runs, no stored sign-in.
	await rm(file);
	const ports = await freePorts(2);
	const [a, b] = await Promise.all([signing(t, {}, { store: new PersistentStore(new FileBackend(file), { pollMs: 20 }), fake, ports }), signing(t, {}, { store: new PersistentStore(new FileBackend(file), { pollMs: 20 }), fake, ports })]);
	const tokens = await Promise.all([a.session.token(), b.session.token()]);
	assert.equal(new Set(tokens).size, 2);
	assert.deepEqual([a.shown.length, b.shown.length], [1, 1]);
	const kept = await backend.get(account(fake));
	assert.ok(kept && fake.oauth!.accepts(kept));
	// Both stay usable past expiry: one refreshes the stored token, the other its own.
	a.advance(400);
	b.advance(400);
	await Promise.all([a.client.call('search_knowledge', {}), b.client.call('search_knowledge', {})]);
	assert.deepEqual([a.shown.length, b.shown.length], [1, 1]);
	const after = await backend.get(account(fake));
	assert.ok(after && fake.oauth!.accepts(after), 'the rotation was not lost');
});

test('a sign-in the keychain does not take is held in memory, and the warning says so without blaming a sandbox', async (t) => {
	const file = join(await scratch(t), 'store.json');
	const inner = new FileBackend(file);
	// The probe passes; the token's own write fails (too long, a locked keychain, a prompt nobody answered).
	const store = new PersistentStore({ lockPath: inner.lockPath, probe: () => inner.probe(), get: (a) => inner.get(a), delete: (a) => inner.delete(a), set: async () => { throw new Error('cannot be stored'); } }, { pollMs: 20 });
	const run = await signing(t, { expiresIn: 300 }, { store });
	await run.client.call('search_knowledge', {});
	assert.deepEqual(run.warnings.map((text) => /could not be saved in the keychain/.test(text) && !/sandbox/.test(text)), [true]);
	// It goes on in memory.
	run.advance(400);
	await run.session.token();
	assert.equal(run.shown.length, 1);
	assert.equal(run.warnings.length, 1);
	// A plain-http server's sign-in is never stored, and the run says so.
	const plain = await signing(t, {}, { store: new MemoryStore('plain-http') });
	await plain.session.token();
	assert.deepEqual(plain.warnings.map((text) => /not kept for a plain-http Editorial MCP/.test(text)), [true]);
});

test('a port this shell may not listen on is not reported as a port in use', () => {
	const notAllowed = /this shell may not listen on ports 47613 and 47614 on this computer \(a sandbox or a firewall rule\)\. Run the command outside the sandbox/;
	assert.match(listenFailure([47613, 47614], ['EACCES', 'EACCES']), notAllowed);
	assert.match(listenFailure([47613, 47614], ['EADDRINUSE', 'EACCES']), notAllowed);
	assert.match(listenFailure([47613], ['EPERM']), /may not listen on port 47613 on this computer/);
	const inUse = listenFailure([47613, 47614], ['EADDRINUSE', 'EADDRINUSE']);
	assert.match(inUse, /ports 47613 and 47614 on this computer are in use\. Wait for another Spotlight sign-in/);
	assert.ok(!/may not listen/.test(inUse));
	const unknown = listenFailure([47613, 47614], ['EADDRINUSE', 'ENOBUFS']);
	assert.match(unknown, /listening on ports 47613 and 47614 on this computer failed \(EADDRINUSE, ENOBUFS\)/);
	assert.ok(!/in use|may not listen/.test(unknown));
});

test('after the sign-in address, the run says whether a browser was opened, so the member knows if the address is still needed', async (t) => {
	for (const [openBrowser, expected] of [[async () => ({ ok: true }), BROWSER_OPENED], [async () => ({ ok: false }), BROWSER_NOT_OPENED], [async () => { throw new Error('no opener'); }, BROWSER_NOT_OPENED]] as const) {
		const fake = await startFakeEditorial({ oauth: {} });
		t.after(() => fake.close());
		const lines: string[] = [];
		const session = new OAuthSession({
			url: fake.url, clientId: FAKE_CLIENT_ID, store: new MemoryStore('plain-http'), ports: await freePorts(2), env: {}, openBrowser,
			warn: (text) => lines.push(text),
			say: (line) => { lines.push(line); void followSignIn(line.slice(SIGN_IN_URL_PREFIX.length)); },
		});
		await session.token();
		await new Promise((done) => setImmediate(done));
		// The address line comes first, unchanged; the note follows it.
		const address = lines.findIndex((line) => line.startsWith(`${SIGN_IN_URL_PREFIX}http://127.0.0.1:`));
		assert.ok(address >= 0 && lines.indexOf(expected) > address, lines.join('\n'));
	}
	assert.match(BROWSER_OPENED, /only if no sign-in page appeared/);
});

test('requests of one run share one sign-in and one refresh', async (t) => {
	const run = await signing(t, { expiresIn: 300 });
	await Promise.all([run.client.call('search_knowledge', {}), run.session.token(), run.session.token()]);
	assert.equal(run.shown.length, 1);
	run.advance(400);
	await Promise.all([run.session.token(), run.session.token(), run.session.token()]);
	assert.deepEqual(run.fake.oauth!.grants, ['authorization_code', 'refresh_token']);
});
