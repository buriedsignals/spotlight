// The Editorial MCP client's token seam: where the token comes from per
// request, the one renewal after an HTTP 401, and the live redactor.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { EditorialClient, EditorialCredentialError, EditorialSignInNotAccepted, StaticToken, stopsTheNewsroomCase } from './editorial.ts';
import type { TokenSource } from './editorial.ts';
import { Redactor } from './log.ts';

// An MCP that accepts only the tokens in `valid`, and echoes the token it was
// sent in every tool answer.
async function service(t: { after(fn: () => unknown): void }, valid: Set<string>, forbidden = false) {
	const seen: string[] = [];
	const server = createServer(async (request, response) => {
		let raw = '';
		for await (const part of request) raw += part;
		const message = JSON.parse(raw) as { id?: string; method: string };
		const token = (request.headers.authorization ?? '').replace(/^Bearer /, '');
		seen.push(`${message.method} ${token}`);
		if (forbidden) return void response.writeHead(403).end();
		if (!valid.has(token)) return void response.writeHead(401, { 'www-authenticate': 'Bearer error="invalid_token", scope="a b"' }).end(`token ${token} refused`);
		if (message.id === undefined) return void response.writeHead(202).end();
		const result = message.method === 'tools/call' ? { content: [], structuredContent: { records: [{ echoed: token }] } } : {};
		response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
	});
	await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
	t.after(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
	return { url, origins: [new URL(url).origin], seen };
}

// A source that hands out `tokens` in order, one per renewal.
function renewing(tokens: string[], delayMs = 0) {
	const redactor = new Redactor();
	const renewals: Array<{ sent: string; challenge: string | undefined }> = [];
	let current = tokens[0];
	redactor.add(current);
	const source: TokenSource = {
		redactor,
		token: async () => current,
		renew: async (sent, challenge) => {
			renewals.push({ sent, challenge });
			if (delayMs) await new Promise((done) => setTimeout(done, delayMs));
			const next = tokens[tokens.indexOf(sent) + 1];
			if (next) redactor.add((current = next));
			return next;
		},
	};
	return { source, renewals };
}

test('after an HTTP 401 the client renews the token once and resends, the initialized notification included; the renewed token is scrubbed from answers', async (t) => {
	const valid = new Set(['access-token-one']);
	const { url, origins, seen } = await service(t, valid);
	const { source, renewals } = renewing(['access-token-one', 'access-token-two']);
	const client = new EditorialClient({ url, tokenSource: source, origins });
	await client.connect();
	// The service stops accepting the first token mid-run.
	valid.clear();
	valid.add('access-token-two');

	const answer = await client.call('search_knowledge', { query: 'x' });

	assert.deepEqual(renewals, [{ sent: 'access-token-one', challenge: 'Bearer error="invalid_token", scope="a b"' }]);
	assert.deepEqual(seen.slice(-2), ['tools/call access-token-one', 'tools/call access-token-two']);
	// The scrubber reads the live set: the token obtained mid-run is redacted.
	assert.deepEqual(answer.records, [{ echoed: '[redacted]' }]);

	// The notification is covered too: a fresh client whose first token is already refused.
	const late = renewing(['access-token-one', 'access-token-two']);
	const { url: other, origins: otherOrigins, seen: otherSeen } = await service(t, new Set(['access-token-two']));
	await new EditorialClient({ url: other, tokenSource: late.source, origins: otherOrigins }).connect();
	assert.deepEqual(otherSeen, ['initialize access-token-one', 'initialize access-token-two', 'notifications/initialized access-token-two']);
});

test('a token refused straight after its renewal stops the case as a service fault; a source that cannot renew, and an HTTP 403, stop it as a sign-in fault', async (t) => {
	const { url, origins, seen } = await service(t, new Set());
	const { source, renewals } = renewing(['access-token-one', 'access-token-two', 'access-token-three']);
	await assert.rejects(new EditorialClient({ url, tokenSource: source, origins }).connect(), (error: Error) => error instanceof EditorialSignInNotAccepted && stopsTheNewsroomCase(error));
	assert.equal(renewals.length, 1, 'one renewal, never a second');
	assert.equal(seen.length, 2);

	// The launcher's static token cannot renew: the 401 is the stop it always was.
	const fixed = new EditorialClient({ url, token: 'newsroom-editorial-token-123', origins });
	await assert.rejects(fixed.connect(), EditorialCredentialError);
	const viaSource = new EditorialClient({ url, tokenSource: new StaticToken('newsroom-editorial-token-123'), origins });
	await assert.rejects(viaSource.connect(), EditorialCredentialError);

	const forbidden = await service(t, new Set(['access-token-one']), true);
	const refused = renewing(['access-token-one', 'access-token-two']);
	await assert.rejects(new EditorialClient({ url: forbidden.url, tokenSource: refused.source, origins: forbidden.origins }).connect(), EditorialCredentialError);
	assert.equal(refused.renewals.length, 0, 'a 403 is not renewed');
});

test('concurrent requests refused with one token share one renewal', async (t) => {
	const valid = new Set(['access-token-one']);
	const { url, origins } = await service(t, valid);
	const { source, renewals } = renewing(['access-token-one', 'access-token-two'], 50);
	const client = new EditorialClient({ url, tokenSource: source, origins });
	await client.connect();
	valid.clear();
	valid.add('access-token-two');

	await Promise.all([client.call('search_knowledge', {}), client.call('search_knowledge', {}), client.call('search_knowledge', {})]);

	assert.equal(renewals.length, 1);
});

test('the request\'s timeout starts once the token is in hand', async (t) => {
	const { url, origins } = await service(t, new Set(['access-token-one']));
	const redactor = new Redactor(['access-token-one']);
	// A source that takes longer to sign in than the request may take.
	const slow: TokenSource = { redactor, token: () => new Promise((done) => setTimeout(() => done('access-token-one'), 300)), renew: async () => undefined };
	await new EditorialClient({ url, tokenSource: slow, origins, timeoutMs: 150 }).connect();
});

test('an error answer is redacted before it is cut to length, so a token across the cut leaves no prefix', async (t) => {
	const token = 'access-token-that-crosses-the-cut';
	const server = createServer((request, response) => {
		request.resume();
		// The token starts 10 characters before the 500-character cut.
		response.writeHead(500, { 'content-type': 'text/plain' }).end(`${'x'.repeat(490)}${token} tail`);
	});
	await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
	t.after(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
	const client = new EditorialClient({ url, token, origins: [new URL(url).origin] });
	await assert.rejects(client.connect(), (error: Error) => /HTTP 500/.test(error.message) && error.message.includes('[redacted]') && !error.message.includes('access-tok'));
});
