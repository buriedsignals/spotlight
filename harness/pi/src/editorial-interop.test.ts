// Opt-in check of the sign-in against a real Field Press server (a FastMCP
// OAuth proxy). It is skipped unless SPOTLIGHT_EDITORIAL_INTEROP_URL names the
// server's Editorial MCP, for example a local one:
//
//   SPOTLIGHT_EDITORIAL_INTEROP_URL=http://127.0.0.1:8000/mcp \
//     node --test harness/pi/src/editorial-interop.test.ts
//
// SPOTLIGHT_EDITORIAL_INTEROP_CLIENT_ID is Spotlight's client ID there (default:
// the document staging serves; the server must be able to fetch it).
//
// The sign-in itself needs a browser. By default the test prints the sign-in
// address and waits for a person to open it. With
// SPOTLIGHT_EDITORIAL_INTEROP_FAKE_IDP=1 a scripted browser does it instead:
// that works only against a server run with Field Press's FakeIdentityProvider,
// whose authorize step the script stands in for.
//
// Tokens stay in memory. Nothing here touches the keychain or a case.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EditorialClient } from './editorial.ts';
import { KEYCHAIN_SERVICE, OAuthSession, PersistentStore, SIGN_IN_URL_PREFIX, discover, keychainCommand, storeAccount } from './editorial-auth.ts';
import type { StoreBackend } from './editorial-auth.ts';

const URL_ENV = process.env.SPOTLIGHT_EDITORIAL_INTEROP_URL?.trim();
const CLIENT_ID = process.env.SPOTLIGHT_EDITORIAL_INTEROP_CLIENT_ID?.trim() || 'https://spotlight-service-staging.onrender.com/oauth/spotlight-harness.json';
const SCRIPTED = process.env.SPOTLIGHT_EDITORIAL_INTEROP_FAKE_IDP === '1';

// What a browser does with the sign-in address, against a server whose
// identity provider is Field Press's fake: follow the redirects with the
// server's cookies, approve the consent form when one is shown, and return
// from the identity provider with the fake's code.
async function scriptedBrowser(address: string, origin: string): Promise<void> {
	const cookies = new Map<string, string>();
	let next: { url: string; init?: RequestInit } = { url: address };
	for (let hop = 0; hop < 12; hop += 1) {
		const target = new URL(next.url);
		const ours = target.origin === origin;
		const response = await fetch(next.url, {
			...next.init,
			redirect: 'manual',
			headers: { ...(next.init?.headers as Record<string, string> | undefined), 'sec-fetch-site': 'none', ...(ours && cookies.size ? { cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; ') } : {}) },
		});
		if (target.hostname === '127.0.0.1' && target.pathname === '/callback' && !ours) return void (await response.text());
		for (const cookie of ours ? response.headers.getSetCookie() : []) {
			const [pair] = cookie.split(';');
			cookies.set(pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1));
		}
		const location = response.headers.get('location');
		if (location) {
			const to = new URL(location, next.url);
			// The identity provider's authorize step: the fake has none, so return from it.
			if (to.origin !== origin && !(to.hostname === '127.0.0.1' && to.pathname === '/callback')) {
				const back = new URL(to.searchParams.get('redirect_uri') ?? '');
				assert.equal(back.origin, origin, 'the identity provider returns to the server');
				back.searchParams.set('code', 'idp-code');
				back.searchParams.set('state', to.searchParams.get('state') ?? '');
				next = { url: back.href };
			} else {
				next = { url: to.href };
			}
			continue;
		}
		// The consent form.
		const page = await response.text();
		const csrf = /name="csrf_token" value="([^"]+)"/.exec(page)?.[1];
		assert.ok(csrf, `the server showed a page that is not its consent form (HTTP ${response.status})`);
		next = {
			url: `${target.origin}${target.pathname}`,
			init: { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ txn_id: target.searchParams.get('txn_id') ?? '', action: 'approve', csrf_token: csrf }).toString() },
		};
	}
	assert.fail('the sign-in did not reach the callback');
}

test('interop: a real Field Press server passes every discovery check', { skip: !URL_ENV }, async () => {
	const found = await discover(URL_ENV!);
	assert.equal(new URL(found.tokenEndpoint).origin, new URL(URL_ENV!).origin);
	console.log(`discovered: resource ${found.resource}, issuer ${found.issuer}, iss ${found.issRequired ? 'promised' : 'not promised'}, scopes ${found.scopes?.join(' ') ?? '(none)'}`);
});

test('interop: sign-in, a call, a refresh and the rotation against a real Field Press server', { skip: !URL_ENV, timeout: 6 * 60_000 }, async (t) => {
	const origin = new URL(URL_ENV!).origin;
	const dir = await mkdtemp(join(tmpdir(), 'spotlight-interop-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	// In memory, behind the production store and its lock.
	const items = new Map<string, string>();
	const backend: StoreBackend = {
		lockPath: join(dir, 'store.lock'),
		probe: async () => true,
		get: async (account) => items.get(account),
		set: async (account, token) => void items.set(account, token),
		delete: async (account) => void items.delete(account),
	};
	let now = Date.now();
	const warnings: string[] = [];
	const session = new OAuthSession({
		url: URL_ENV!,
		clientId: CLIENT_ID,
		store: new PersistentStore(backend),
		clock: () => now,
		warn: (text) => warnings.push(text),
		say: (line) => {
			const address = line.slice(SIGN_IN_URL_PREFIX.length);
			if (SCRIPTED) scriptedBrowser(address, origin).catch((error) => console.error(`scripted browser: ${(error as Error).message}`));
			else console.log(`Open this address in a browser and sign in:\n${address}`);
		},
	});
	const client = new EditorialClient({ url: URL_ENV!, tokenSource: session, origins: [origin] });

	await client.connect();
	assert.deepEqual(warnings, [], 'the server issued a renewable sign-in and it was stored');
	const account = storeAccount((await discover(URL_ENV!)).resource, CLIENT_ID);
	const first = items.get(account);
	assert.ok(first, 'a refresh token was stored');
	// It fits the keychain: characters and length.
	keychainCommand('add', { service: KEYCHAIN_SERVICE, account, token: first });
	console.log(`refresh token: ${first.length} characters`);

	// Past the access token's lifetime: a refresh, and the refresh token rotates.
	const before = await session.token();
	now += 6 * 60_000;
	const after = await session.token();
	assert.notEqual(after, before);
	const rotated = items.get(account);
	assert.ok(rotated && rotated !== first, 'the refresh token rotated and the new one was stored');
	assert.ok(await client.offers('create_ids'), 'the MCP accepts the refreshed token');
	assert.equal(session.redactor.redact(`${first} ${rotated} ${before} ${after}`), '[redacted] [redacted] [redacted] [redacted]');
});
