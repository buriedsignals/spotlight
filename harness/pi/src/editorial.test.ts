// The Editorial MCP client against fake Editorial MCP servers on 127.0.0.1:
// where a request carrying the newsroom token may go, and what a revoked
// token does. No network.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EditorialClient, EditorialCredentialError, EditorialRefused, editorialClient, ensureCaseRegistered, pendingSubmission, stopsTheNewsroomCase, submitCase } from './editorial.ts';
import type { RunPackage } from './editorial.ts';
import { FAKE_REVIEW_URL, startFakeEditorial } from './test-support/fake-editorial.ts';
import type { UploadRefusal } from './test-support/fake-editorial.ts';
import { editorialTools } from './tools/editorial.ts';
import { caseAtIngest, newsroomEnv, requestNewsroomIngest, workspace } from './test-support/launch.ts';
import { CHECKOUT_ROOT } from './roles.ts';
import { runFixed } from './tools/run.ts';
import { readConfig } from './config.ts';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';

const origin = (url: string) => new URL(url).origin;
const CASE = '00000000-0000-4000-8000-00000000ca5e';
const BATCH = '00000000-0000-4000-8000-0000000ba7c4';
const REVIEW_PAGE = 'https://editorial.newsroom.example/review/rev-1?cap=secret-capability';
// The service's answer to a stored batch, for the batch the harness sent.
const stored = (args: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
	batch_info: { id: (args.request as { batch_id: string }).batch_id, status: 'submitted' },
	...more,
});

// An Editorial MCP that sends its headers and part of an answer, then breaks
// the connection (`cut`), or that never answers.
async function halfAnswering(t: { after(fn: () => unknown): void }, cut: boolean): Promise<EditorialClient> {
	const server = createServer((request, response) => {
		request.resume();
		if (!cut) return;
		response.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
		response.write('{"jsonrpc":');
		setTimeout(() => response.destroy(), 20);
	});
	await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
	t.after(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
	return new EditorialClient({ url, token: 'newsroom-editorial-token-123', origins: [origin(url)] });
}

test('a request carrying the newsroom token goes only to an allowed newsroom endpoint: another host and a redirect are refused before the token leaves', async (t) => {
	const newsroom = await startFakeEditorial({ sse: true });
	const elsewhere = await startFakeEditorial({ token: newsroom.token });
	const redirecting = await startFakeEditorial({ token: newsroom.token, redirectTo: elsewhere.url });
	t.after(() => Promise.all([newsroom.close(), elsewhere.close(), redirecting.close()]));

	// The allowed endpoint answers over SSE, as Streamable HTTP allows.
	const client = new EditorialClient({ url: newsroom.url, token: newsroom.token, origins: [origin(newsroom.url)] });
	const answer = await client.call('search_knowledge', { query: 'Acme' });
	assert.match(JSON.stringify(answer.records), /Prior reporting on Acme/);
	assert.ok(newsroom.requests.every((request) => request.authorization === `Bearer ${newsroom.token}`));

	// Off the allowlist: refused at construction, nothing sent.
	assert.throws(
		() => new EditorialClient({ url: elsewhere.url, token: newsroom.token, origins: [origin(newsroom.url)] }),
		(error: Error) => error instanceof EditorialRefused && /not one of the newsroom's allowed endpoints/.test(error.message),
	);
	// An allowed endpoint that redirects elsewhere: the redirect is not followed.
	const redirected = new EditorialClient({ url: redirecting.url, token: newsroom.token, origins: [origin(redirecting.url)] });
	await assert.rejects(redirected.call('search_knowledge', { query: 'Acme' }), EditorialRefused);
	assert.equal(elsewhere.requests.length, 0, 'the token never reached a host outside the allowlist');
});

test('a revoked token stops with a plain sign-in message that never shows the token, even when the server echoes it', async (t) => {
	const newsroom = await startFakeEditorial();
	t.after(() => newsroom.close());
	const client = new EditorialClient({ url: newsroom.url, token: newsroom.token, origins: [origin(newsroom.url)] });
	await client.call('get_record', { record_id: 'claim:1' });
	newsroom.revoke();

	const error = await client.call('get_record', { record_id: 'claim:1' }).then(
		() => assert.fail('a revoked token was accepted'),
		(caught: Error) => caught,
	);
	assert.ok(error instanceof EditorialCredentialError);
	assert.match(error.message, /sign-in is no longer valid \(revoked or expired\)\. Sign in again/);
	assert.ok(!error.message.includes(newsroom.token));
});

test('a tool error reaches the caller without any address in it', async (t) => {
	const newsroom = await startFakeEditorial({
		handlers: { get_record: () => ({ isError: true, text: 'no such record, see https://editorial.newsroom.example/review/rev-1?cap=secret-capability' }) },
	});
	t.after(() => newsroom.close());
	const client = new EditorialClient({ url: newsroom.url, token: newsroom.token, origins: [origin(newsroom.url)] });
	const error = await client.call('get_record', {}).then(() => assert.fail('a tool error was accepted'), (caught: Error) => caught);
	assert.equal(error.message, 'get_record: no such record, see [address removed]');
});

test('an HTTP or protocol error from the server reaches no log or case file with a review capability in it', async () => {
	const url = 'https://editorial.newsroom.example/mcp';
	const page = 'https://editorial.newsroom.example/review/rev-1?cap=secret-capability';
	for (const answer of [
		(id: string) => new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: `see ${page}` } }), { headers: { 'content-type': 'application/json' } }),
		() => new Response(`unavailable, see ${page}`, { status: 500 }),
		() => new Response(`unavailable, see ${page.replace('https:', '')}`, { status: 500 }),
		(id: string) => Response.json({ jsonrpc: '1.0', id, result: {} }),
	]) {
		const fetchImpl: typeof fetch = async (_url, init) => answer(JSON.parse(String(init?.body)).id);
		const client = new EditorialClient({ url, token: 'newsroom-editorial-token-123', origins: [origin(url)], fetchImpl });
		const error = await client.connect().then(() => assert.fail('an error was accepted'), (caught: Error) => caught);
		assert.ok(stopsTheNewsroomCase(error) && !error.message.includes('secret-capability'), error.message);
	}
});

test('an answer larger than the cap is not read to its end: the read stops and the newsroom case stops', async () => {
	const url = 'https://editorial.newsroom.example/mcp';
	let pulled = 0;
	const fetchImpl: typeof fetch = async () =>
		new Response(new ReadableStream({ pull: (stream) => (pulled++ < 64 ? stream.enqueue(new Uint8Array(1024 * 1024).fill(32)) : stream.close()) }), { headers: { 'content-type': 'application/json' } });
	const client = new EditorialClient({ url, token: 'newsroom-editorial-token-123', origins: [origin(url)], fetchImpl });
	const error = await client.connect().then(() => assert.fail('an oversized answer was accepted'), (caught: Error) => caught);
	assert.ok(stopsTheNewsroomCase(error) && /larger than/.test(error.message), String(error));
	assert.ok(pulled <= 20, `read ${pulled} MiB`);
});

test('newsroom data handed to a model is capped, with a marker saying so', async () => {
	const search = editorialTools(async () => JSON.stringify({ records: [{ record_id: 'claim:1', summary: 'x'.repeat(100_000) }] })).find((tool) => tool.name === 'search_knowledge')!;
	const text = ((await search.execute('id', { query: 'Acme' }, undefined, undefined, undefined as never)).content[0] as { text: string }).text;
	assert.ok(text.length < 25_000, `${text.length} characters`);
	assert.match(text, /\[\.\.\. truncated at 20000 characters\]\nNEWSROOM_DATA \S+>>>$/);
});

test('a successful but malformed tool result stops the newsroom case: ids the service did not issue, a stored batch without its id, a review address that is not an http(s) URL', async () => {
	const url = 'https://editorial.newsroom.example/mcp';
	for (const [tool, result] of [
		['get_record', { content: 'not a list' }],
		['get_record', { content: [null] }],
		['get_record', { isError: 'yes', content: [{ type: 'text', text: '{}' }] }],
		['search_knowledge', { structuredContent: { records: 'not-an-array' } }],
		['get_record', { structuredContent: { record: [] } }],
		['traverse', { structuredContent: { root: 'claim:1', nodes: [] } }],
		['get_record', `{"structuredContent":${'{"a":'.repeat(100_000)}1${'}'.repeat(100_000)}}`],
		['create_ids', { structuredContent: { result: 42 } }],
		['create_ids', { structuredContent: { result: [] } }],
		['create_ids', { structuredContent: { result: [BATCH, 42] } }],
		['register_case', { structuredContent: { name: 'case-a' } }],
		['get_knowledge_batch_info', { structuredContent: { id: BATCH } }],
		['start_case_review', { structuredContent: { batch_info: {} } }],
		['start_case_review', { structuredContent: { batch_info: { id: 42 } } }],
		['start_case_review', { structuredContent: { batch_info: 'not-an-object', batch: { batch_info: { id: BATCH } } } }],
		['start_case_review', { structuredContent: { batch: { batch_info: {} } } }],
		['start_case_review', { structuredContent: { batch_info: { id: BATCH }, review_url: 42 } }],
		['start_case_review', { structuredContent: { batch_info: { id: BATCH }, review_url: 'not-a-url' } }],
		['start_case_review', { structuredContent: { batch: { batch_info: { id: BATCH } }, review_url: 'not-a-url' } }],
	] as const) {
		const fetchImpl: typeof fetch = async (_url, init) => {
			const message = JSON.parse(String(init?.body)) as { id?: string; method: string };
			if (message.id === undefined) return new Response(null, { status: 202 });
			if (message.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: message.id, result: {} });
			// A string is the raw JSON of the result.
			return typeof result === 'string' ? new Response(`{"jsonrpc":"2.0","id":"${message.id}","result":${result}}`) : Response.json({ jsonrpc: '2.0', id: message.id, result });
		};
		const client = new EditorialClient({ url, token: 'newsroom-editorial-token-123', origins: [origin(url)], fetchImpl });
		const shown = JSON.stringify(result).slice(0, 200);
		const error = await client.call(tool, {}).then(() => assert.fail(`${tool} accepted ${shown}`), (caught: Error) => caught);
		assert.ok(stopsTheNewsroomCase(error), `${shown}: ${String(error)}`);
	}
});

test('a stored batch is read from either answer shape: batch_info at the top level, or nested in batch from a service before fieldpress-app #73', async () => {
	const url = 'https://editorial.newsroom.example/mcp';
	for (const answer of [
		{ batch_info: { id: BATCH, status: 'submitted' }, review_url: REVIEW_PAGE },
		{ batch: { batch_info: { id: BATCH, status: 'submitted' }, records: {} }, review_url: REVIEW_PAGE },
	]) {
		const fetchImpl: typeof fetch = async (_url, init) => {
			const message = JSON.parse(String(init?.body)) as { id?: string; method: string };
			if (message.id === undefined) return new Response(null, { status: 202 });
			if (message.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: message.id, result: {} });
			return Response.json({ jsonrpc: '2.0', id: message.id, result: { structuredContent: answer } });
		};
		const client = new EditorialClient({ url, token: 'newsroom-editorial-token-123', origins: [origin(url)], fetchImpl });
		assert.deepEqual(await client.call('start_case_review', {}), answer);
	}
});

test('the service holds a batch id once: an identical resend gets the first answer, other content under the id is a conflict, and a new batch waits while another of the case is under review', async (t) => {
	const newsroom = await startFakeEditorial({ cases: [CASE] });
	t.after(() => newsroom.close());
	const client = new EditorialClient({ url: newsroom.url, token: newsroom.token, origins: [origin(newsroom.url)] });
	const [first, second] = ((await client.call('create_ids', { count: 2 })).result as string[]);
	const request = (batch: string, claims: unknown[] = []) => ({ request: { case_id: CASE, batch_id: batch, claims } });

	const stored = await client.call('start_case_review', request(first));
	assert.deepEqual(await client.call('start_case_review', request(first)), stored, 'an identical resend answers as the first send did');
	assert.equal((stored.batch_info as { decision_check_summary: { status: string } }).decision_check_summary.status, 'pending', 'the checks run after the answer');
	assert.deepEqual(await client.call('start_case_review', request(first, [{ id: 'other' }])), {
		rejected: true, category: 'conflict', errors: [`batch_id: batch ${first} was already submitted with different content`],
	});
	const waiting = await client.call('start_case_review', request(second));
	assert.deepEqual([waiting.rejected, waiting.category, waiting.pending_batch_id, waiting.review_url], [true, 'batch_pending_review', first, undefined]);

	newsroom.decideBatch(first, 'rejected');
	assert.equal(((await client.call('start_case_review', request(second))).batch_info as { id: string }).id, second, 'once the first batch is decided, the next one is stored');
	assert.deepEqual(newsroom.staged, [first, second]);
});

test('a refusal keeps its category and the pending batch\'s id only when that is an id', async () => {
	const url = 'https://editorial.newsroom.example/mcp';
	for (const [pending, kept] of [[BATCH, BATCH], [REVIEW_PAGE, undefined]] as const) {
		const refusal = { category: 'batch_pending_review', pending_batch_id: pending, errors: ['case_id: waiting for review'] };
		const fetchImpl: typeof fetch = async (_url, init) => {
			const message = JSON.parse(String(init?.body)) as { id?: string; method: string };
			if (message.id === undefined) return new Response(null, { status: 202 });
			if (message.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: message.id, result: {} });
			return Response.json({ jsonrpc: '2.0', id: message.id, result: { isError: true, structuredContent: refusal, content: [] } });
		};
		const client = new EditorialClient({ url, token: 'newsroom-editorial-token-123', origins: [origin(url)], fetchImpl });
		const answer = await client.call('start_case_review', {});
		assert.deepEqual(answer, { rejected: true, category: 'batch_pending_review', ...(kept ? { pending_batch_id: kept } : {}), errors: ['case_id: waiting for review'] });
	}
});

test('a service that cannot be reached is reported with the transport\'s error code', async () => {
	const server = createServer();
	await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
	const { port } = server.address() as AddressInfo;
	await new Promise((closed) => server.close(closed));
	const url = `http://127.0.0.1:${port}/mcp`;
	const client = new EditorialClient({ url, token: 'newsroom-editorial-token-123', origins: [origin(url)] });
	const error = await client.connect().then(() => assert.fail('a closed port answered'), (caught: Error) => caught);
	assert.ok(stopsTheNewsroomCase(error), String(error));
	assert.match(error.message, /could not be reached: .*\(ECONNREFUSED\)$/);
});

test('when the first caller cancels during a shared session restart, the other callers still get their answers', async (t) => {
	const newsroom = await startFakeEditorial();
	t.after(() => newsroom.close());
	// The new session's initialize takes a moment, so the cancel lands mid-way.
	let initializes = 0;
	const slowInitialize: typeof fetch = async (url, init) => {
		if (JSON.parse(String(init?.body)).method === 'initialize' && ++initializes === 2) await new Promise((done) => setTimeout(done, 200));
		return fetch(url, init);
	};
	const client = new EditorialClient({ url: newsroom.url, token: newsroom.token, origins: [origin(newsroom.url)], fetchImpl: slowInitialize });
	await client.connect();
	newsroom.endSessions();
	const first = new AbortController();
	const cancelled = client.call('get_record', { record_id: 'claim:1' }, first.signal).then(() => assert.fail('a cancelled call finished'), (caught: Error) => caught);
	const other = client.call('get_record', { record_id: 'claim:2' });
	setTimeout(() => first.abort(), 50);
	assert.equal((await cancelled).name, 'AbortError');
	assert.equal(((await other).record as { record_id: string }).record_id, 'claim:2');
});

test('an answer that carries the token comes back with the token redacted, in values and in keys', async (t) => {
	const newsroom = await startFakeEditorial({
		handlers: {
			search_knowledge: () => ({ records: [{ record_id: 'claim:1', summary: `echo newsroom-editorial-token-123 here` }], ['newsroom-editorial-token-123']: true }),
		},
	});
	t.after(() => newsroom.close());
	const client = new EditorialClient({ url: newsroom.url, token: newsroom.token, origins: [origin(newsroom.url)] });
	const answer = JSON.stringify(await client.call('search_knowledge', { query: 'Acme' }));
	assert.ok(!answer.includes(newsroom.token), answer);
	assert.match(answer, /echo \[redacted\] here/);
});

test('when the server ends the session under concurrent calls, the client starts one new session and every call succeeds', async (t) => {
	const newsroom = await startFakeEditorial();
	t.after(() => newsroom.close());
	const client = new EditorialClient({ url: newsroom.url, token: newsroom.token, origins: [origin(newsroom.url)] });
	await client.connect();
	newsroom.endSessions();
	const answers = await Promise.all([
		client.call('get_record', { record_id: 'claim:1' }),
		client.call('get_record', { record_id: 'claim:2' }),
		client.call('get_record', { record_id: 'claim:3' }),
	]);
	assert.deepEqual(answers.map((answer) => (answer.record as { record_id: string }).record_id), ['claim:1', 'claim:2', 'claim:3']);
	assert.equal(newsroom.requests.filter((request) => request.method === 'initialize').length, 2, 'the first session and one new one');
});

// A case at ingest with ingestion requested and registered, and a client for
// a fake Editorial MCP answering with `handlers`.
test('a knowledge answer reaches the model without any review capability: no review_url key, no newsroom-endpoint address (absolute or protocol-relative) as a value or as a key', async (t) => {
	let reviewPage = '';
	let hostRelative = '';
	const newsroom = await startFakeEditorial({
		handlers: {
			get_record: () => ({ record: { record_id: 'claim:1', source_url: 'https://registry.example.org/company/42', note: `reviewed at ${reviewPage}, also ${hostRelative}`, links: [{ review_url: 'https://editorial.newsroom.example/review/rev-1?cap=secret-capability' }], reviews: { [reviewPage]: 'pending', [hostRelative]: 'pending' } } }),
		},
	});
	t.after(() => newsroom.close());
	reviewPage = `${origin(newsroom.url)}/review/rev-1?cap=secret-capability`;
	hostRelative = `//${new URL(newsroom.url).host}/review/rev-2?cap=secret-capability`;
	const client = new EditorialClient({ url: newsroom.url, token: newsroom.token, origins: [origin(newsroom.url)] });
	const answer = JSON.stringify(await client.call('get_record', { record_id: 'claim:1' }));
	assert.ok(!answer.includes('secret-capability') && !answer.includes('review_url'), answer);
	assert.match(answer, /registry\.example\.org\/company\/42/, 'a source address on another host stays');
});

async function submittable(t: { after(fn: () => unknown): void }, handlers: Parameters<typeof startFakeEditorial>[0]['handlers'], more: Parameters<typeof startFakeEditorial>[0] = {}) {
	const space = await workspace(t);
	const newsroom = await startFakeEditorial({ handlers, cases: [CASE], ...more });
	t.after(() => newsroom.close());
	const env = newsroomEnv(space, [], newsroom);
	const caseDir = await caseAtIngest(space, ['--proposal']);
	await requestNewsroomIngest(caseDir, env);
	// Run as the launcher runs it (runFixed, with its output limit).
	const runPackage: RunPackage = (args, input) =>
		runFixed(process.env.SPOTLIGHT_PYTHON ?? 'python3', [join(CHECKOUT_ROOT, 'scripts', 'newsroom-package.py'), ...args], {
			env: { ...process.env, SPOTLIGHT_CONFIG: env.SPOTLIGHT_CONFIG } as Record<string, string>,
			cwd: CHECKOUT_ROOT,
			input: input === undefined ? '' : JSON.stringify(input),
		});
	const client = new EditorialClient({ url: newsroom.url, token: newsroom.token, origins: [origin(newsroom.url)] });
	await runPackage(['register', caseDir], { case_ref: CASE, title: 'case-a', editorial_origin: origin(newsroom.url), client_case_id: 'case-a', confirmed: true });
	return { caseDir, runPackage, client, caseRef: CASE, newsroom, newsroomOrigin: origin(newsroom.url) };
}

test('Submit sends the approved batch under the service\'s ids, opens the newsroom review page in the member\'s browser and keeps its address out of the outcome, the receipts and the case', async (t) => {
	const { caseDir, runPackage, client, caseRef, newsroom } = await submittable(t, {
		start_case_review: (args) => stored(args, { review_url: REVIEW_PAGE }),
		get_knowledge_batch_info: (args) => ({ id: args.batch_id, status: 'submitted', review_url: REVIEW_PAGE }),
	});
	const opened: string[] = [];

	const outcome = await submitCase({ client, caseRef, caseDir, runPackage, openReview: async (url) => (opened.push(url), true) });

	assert.deepEqual(opened, [REVIEW_PAGE]);
	assert.equal(outcome.state, 'submitted');
	assert.equal((outcome as { review_opened: boolean }).review_opened, true);
	// The batch travels as the service's input: the registered case, the batch id it issued, each record under an id it issued.
	const [{ request }] = newsroom.callsOf('start_case_review') as Array<{ request: { case_id: string; batch_id: string; claims: Array<{ id: string }> } }>;
	const approved = JSON.parse(await readFile(join(caseDir, 'data', 'knowledge-batch.json'), 'utf8')) as { claims: Array<{ id: string }> };
	// The case keeps which id each record went under, for this case's next batch.
	const kept = JSON.parse(await readFile(join(caseDir, 'data', 'newsroom-ids.json'), 'utf8')).record_ids as Array<{ type: string; id: string; uuid: string }>;
	const keptFor = (id: string) => kept.find((entry) => entry.type === 'claim' && entry.id === id)?.uuid;
	assert.deepEqual([request.case_id, request.batch_id, request.claims.map((claim) => claim.id)], [caseRef, newsroom.staged[0], approved.claims.map((claim) => keptFor(claim.id))]);
	assert.ok(request.claims.length > 0 && request.claims.every((claim) => /^00000000-0000-4000-8000-\d{12}$/.test(claim.id)), 'every record id is one the service issued');
	assert.equal(new Set(kept.map((entry) => entry.uuid)).size, kept.length, 'no id serves two records');
	const written = [JSON.stringify(outcome)];
	for (const entry of await readdir(caseDir, { recursive: true, withFileTypes: true })) {
		if (entry.isFile()) written.push(await readFile(join(entry.parentPath, entry.name), 'utf8').catch(() => ''));
	}
	assert.ok(!written.join('\n').includes('secret-capability'), 'the review address is nowhere a model can read');
	assert.ok(!written.join('\n').includes('review_url'));
});

test('a service that still nests the stored batch (batch.batch_info, before fieldpress-app #73) gets the batch submitted as before', async (t) => {
	const { caseDir, runPackage, client, caseRef } = await submittable(t, {
		start_case_review: (args) => ({ batch: { batch_info: { id: (args.request as { batch_id: string }).batch_id, status: 'submitted' }, records: {} }, review_url: REVIEW_PAGE }),
	});
	const opened: string[] = [];
	const outcome = await submitCase({ client, caseRef, caseDir, runPackage, openReview: async (url) => (opened.push(url), true) });
	assert.equal(outcome.state, 'submitted');
	assert.deepEqual(opened, [REVIEW_PAGE]);
});

test('a batch the case cannot prepare stops the newsroom case, and every call names the case validated at the start', async (t) => {
	const { caseDir, runPackage, client, caseRef, newsroom } = await submittable(t, {});
	const refusing: RunPackage = (args, input) => (args[0] === 'request' ? Promise.resolve({ code: 2, stdout: '', stderr: 'newsroom-package: refused: no approved batch' }) : runPackage(args, input));
	await assert.rejects(submitCase({ client, caseRef, caseDir, runPackage: refusing, openReview: async () => true }), (caught: Error) => stopsTheNewsroomCase(caught) && /no approved batch/.test(caught.message));
	const crashing: RunPackage = (args, input) => (args[0] === 'request' ? Promise.reject(new Error('python3 could not run: timed out')) : runPackage(args, input));
	await assert.rejects(submitCase({ client, caseRef, caseDir, runPackage: crashing, openReview: async () => true }), (caught: Error) => stopsTheNewsroomCase(caught) && /timed out/.test(caught.message));
	assert.deepEqual(newsroom.callsOf('start_case_review'), []);

	// The case reference is the one validated at the start, not whatever the file now says.
	await writeFile(join(caseDir, 'data', 'editorial-case.json'), JSON.stringify({ case_ref: BATCH, title: 'x', editorial_origin: 'http://127.0.0.1:9', client_case_id: 'case-a', confirmed: true }));
	await submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true });
	assert.deepEqual((newsroom.callsOf('start_case_review') as Array<{ request: { case_id: string } }>).map((call) => call.request.case_id), [caseRef]);
});

test('a review page that does not open leaves the submission pending; the retry finds the batch stored, sends nothing again and opens the review address the batch status carries', async (t) => {
	const { caseDir, runPackage, client, caseRef, newsroom } = await submittable(t, { start_case_review: (args) => stored(args, { review_url: REVIEW_PAGE }) });
	await assert.rejects(submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => { throw new Error('no browser'); } }), /no browser/);
	assert.equal(await pendingSubmission(runPackage, caseDir), true);

	const opened: string[] = [];
	const outcome = await submitCase({ client, caseRef, caseDir, runPackage, openReview: async (url) => (opened.push(url), true) });
	assert.equal(outcome.state, 'submitted');
	assert.deepEqual(opened, [FAKE_REVIEW_URL]);
	assert.equal((outcome as { notice?: string }).notice, undefined);
	assert.equal(newsroom.callsOf('start_case_review').length, 1, 'a batch id is sent once');
	assert.equal(await pendingSubmission(runPackage, caseDir), false);
	const written: string[] = [];
	for (const entry of await readdir(caseDir, { recursive: true, withFileTypes: true })) {
		if (entry.isFile()) written.push(await readFile(join(entry.parentPath, entry.name), 'utf8').catch(() => ''));
	}
	assert.ok(!written.join('\n').includes(FAKE_REVIEW_URL), 'the recovered address is nowhere a model can read');
});

test('a submission cut off before the service stored the batch is sent again under the same batch id', async (t) => {
	let down = true;
	const { caseDir, runPackage, client, caseRef, newsroom } = await submittable(t, { start_case_review: (args) => (down ? { httpStatus: 503 } : stored(args)) });
	await assert.rejects(submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true }), (caught: Error) => stopsTheNewsroomCase(caught));
	assert.equal(await pendingSubmission(runPackage, caseDir), true);
	down = false;

	const outcome = await submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true });

	assert.equal(outcome.state, 'submitted');
	const sent = (newsroom.callsOf('start_case_review') as Array<{ request: Record<string, unknown> }>).map((call) => call.request);
	assert.equal(sent.length, 2);
	assert.deepEqual(sent[1], sent[0], 'the retry sends the same batch id and the same record ids');
	assert.equal(newsroom.callsOf('create_ids').length, 2, 'the retry asks for no new id: one call for the batch, one for its records');
	// The files went up before the intent was recorded; the resumed submission does not check or send them again.
	assert.equal(newsroom.callsOf('prepare_evidence_upload').length, 1);
	assert.deepEqual(newsroom.uploads.map((upload) => upload.status), [204, 204]);
});

test('a resumed batch the service refuses as already submitted is taken as stored, not as refused', async (t) => {
	// The status read fails twice: once after the batch was stored, once when the next start asks whether it was.
	// (A service from before fieldpress-app #73 refused an identical resend.)
	const { caseDir, runPackage, client, caseRef, newsroom } = await submittable(t, {
		start_case_review: (args, index) => (index === 0 ? stored(args) : { rejected: [`batch_id: batch ${(args.request as { batch_id: string }).batch_id} was already submitted`] }),
		get_knowledge_batch_info: (args, index) => (index < 2 ? { isError: true, text: 'status store busy' } : { id: args.batch_id, status: 'submitted' }),
	});
	await assert.rejects(submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true }), /status store busy/);
	assert.equal(await pendingSubmission(runPackage, caseDir), true);

	const outcome = await submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true });

	assert.equal(outcome.state, 'submitted');
	assert.equal(newsroom.staged.length, 1, 'the service holds one batch');
	assert.equal(JSON.parse(await readFile(join(caseDir, 'data', 'newsroom-submission.json'), 'utf8')).state, 'submitted');
});

test('the reasons a refused batch comes back with carry no review capability into the case or the outcome', async (t) => {
	let page = '';
	const { caseDir, runPackage, client, caseRef, newsroomOrigin } = await submittable(t, { start_case_review: () => ({ rejected: [`claims[0].claim_ref: see ${page}`] }) });
	page = `${newsroomOrigin}/review/rev-1?cap=secret-capability`;

	const outcome = await submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true });

	assert.deepEqual(outcome, { state: 'blocked', errors: ['claims[0].claim_ref: see [address removed]'] });
	const recorded = await readFile(join(caseDir, 'data', 'newsroom-submission.json'), 'utf8');
	assert.match(recorded, /claims\[0\]\.claim_ref: see \[address removed\]/);
	assert.ok(!recorded.includes('secret-capability'), recorded);
});

test('a batch refused because another batch of the case awaits review leaves the case at Ingest, in Spotlight\'s words, pointing to the newsroom\'s home page', async (t) => {
	const OTHER = '00000000-0000-4000-8000-00000000a1b2';
	const { caseDir, runPackage, client, caseRef, newsroom, newsroomOrigin } = await submittable(t, {
		start_case_review: () => ({ rejected: [`case_id: knowledge batch ${OTHER} of this case is waiting for review`], category: 'batch_pending_review', pending_batch_id: OTHER }),
	});

	const outcome = await submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => assert.fail('a refused batch opened a page') });

	assert.equal(outcome.state, 'blocked');
	const [reason] = (outcome as { errors: string[] }).errors;
	assert.match(reason, new RegExp(`another batch of this case \\(${OTHER}\\) is still waiting for the editors' review`));
	assert.ok(reason.includes(`${newsroomOrigin}/,`), reason);
	assert.equal(newsroom.callsOf('get_knowledge_batch_info').length, 1, 'the service was asked whether it holds the batch before it was called refused');
	assert.equal(await pendingSubmission(runPackage, caseDir), false);
	const recorded = JSON.parse(await readFile(join(caseDir, 'data', 'newsroom-submission.json'), 'utf8')) as { state: string; integrity_failures: Array<{ reason: string }> };
	assert.deepEqual([recorded.state, recorded.integrity_failures.map((failure) => failure.reason)], ['blocked', [reason]]);
});

test('a fresh batch the service refuses but, asked, says it holds is submitted, not refused', async (t) => {
	const { caseDir, runPackage, client, caseRef, newsroom } = await submittable(t, {
		start_case_review: (args) => ({ rejected: [`batch_id: batch ${(args.request as { batch_id: string }).batch_id} was already submitted`], category: 'conflict' }),
		get_knowledge_batch_info: (args) => ({ id: args.batch_id, status: 'submitted', review_url: FAKE_REVIEW_URL }),
	});
	let opened = '';

	const outcome = await submitCase({ client, caseRef, caseDir, runPackage, openReview: async (url) => ((opened = url), true) });

	assert.equal(outcome.state, 'submitted');
	assert.equal(opened, FAKE_REVIEW_URL, 'the page opens from the status read');
	assert.equal(newsroom.callsOf('start_case_review').length, 1);
	assert.equal(await pendingSubmission(runPackage, caseDir), false);
});

test('a refusal whose status check fails leaves the submission pending; the next start sends the batch again and records the refusal', async (t) => {
	const { caseDir, runPackage, client, caseRef, newsroom } = await submittable(t, {
		start_case_review: () => ({ rejected: ['claims[0].proposition: must not be empty'] }),
		get_knowledge_batch_info: (_args, index) => (index === 0 ? { httpStatus: 503 } : { isError: true, text: 'no such batch' }),
	});
	await assert.rejects(submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true }), (caught: Error) => stopsTheNewsroomCase(caught));
	assert.equal(await pendingSubmission(runPackage, caseDir), true, 'a refusal is not recorded while the service could not say whether it holds the batch');

	const outcome = await submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true });

	assert.deepEqual(outcome, { state: 'blocked', errors: ['claims[0].proposition: must not be empty'] });
	assert.equal(await pendingSubmission(runPackage, caseDir), false);
	const sent = (newsroom.callsOf('start_case_review') as Array<{ request: Record<string, unknown> }>).map((call) => call.request);
	assert.deepEqual(sent[1], sent[0], 'the next start sends the same batch');
});

test('a review address outside the newsroom\'s endpoints is not opened, and the member and the receipt are told so', async (t) => {
	const { caseDir, runPackage, client, caseRef } = await submittable(t, {});
	const outcome = await submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => false });
	assert.equal(outcome.state, 'submitted');
	assert.match((outcome as { notice?: string }).notice ?? '', /outside the newsroom's allowed endpoints.*newsroom's own tool/);
	const [name] = (await readdir(join(caseDir, 'receipts'))).filter((file) => file.startsWith('submission-'));
	const receipt = JSON.parse(await readFile(join(caseDir, 'receipts', name), 'utf8')) as { review_address?: string };
	assert.match(receipt.review_address ?? '', /^refused/);
	assert.equal(await pendingSubmission(runPackage, caseDir), false);
});

test('an answer whose body breaks after its headers stops the newsroom case', async (t) => {
	const client = await halfAnswering(t, true);
	const error = await client.connect().then(() => assert.fail('a broken answer was accepted'), (caught: unknown) => caught);
	assert.ok(stopsTheNewsroomCase(error), String(error));
});

test('a call the caller cancels is a cancellation, not a newsroom outage', async (t) => {
	const client = await halfAnswering(t, false);
	const controller = new AbortController();
	const call = client.connect(controller.signal).then(() => assert.fail('a cancelled call finished'), (caught: unknown) => caught);
	setTimeout(() => controller.abort(), 20);
	const error = await call;
	assert.equal((error as Error).name, 'AbortError');
	assert.ok(!stopsTheNewsroomCase(error));
});

test('a batch status for another batch leaves the submission pending', async (t) => {
	const { caseDir, runPackage, client, caseRef } = await submittable(t, { get_knowledge_batch_info: () => ({ id: CASE, status: 'approved' }) });
	await assert.rejects(submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true }), /answered for another batch/);
	assert.equal(await pendingSubmission(runPackage, caseDir), true);
});

test('an answer carrying another request\'s id is not taken as this request\'s answer', async (t) => {
	const newsroom = await startFakeEditorial({ answerId: 'another-request' });
	t.after(() => newsroom.close());
	const client = new EditorialClient({ url: newsroom.url, token: newsroom.token, origins: [origin(newsroom.url)] });
	await assert.rejects(client.call('get_record', { record_id: 'claim:1' }), /no readable answer to tools\/call/);
});

test('a case folder holding another case\'s or another endpoint\'s newsroom reference is not started', async (t) => {
	const space = await workspace(t);
	const newsroom = await startFakeEditorial();
	t.after(() => newsroom.close());
	const config = readConfig(newsroomEnv(space, [{ name: 'model', base_url: 'http://127.0.0.1:9/v1', model: 'm', inference: 'own' }], newsroom, { SPOTLIGHT_CASE_ID: 'case-b' }));
	await mkdir(join(config.caseDir, 'data'), { recursive: true });
	await writeFile(join(config.caseDir, 'data', 'editorial-case.json'), JSON.stringify({ case_ref: 'nr-case-a', title: 'case-a', editorial_origin: origin(newsroom.url), client_case_id: 'case-a', confirmed: true }));
	const client = new EditorialClient({ url: newsroom.url, token: newsroom.token, origins: [origin(newsroom.url)] });
	await assert.rejects(ensureCaseRegistered(client, config, async () => ({ code: 0, stdout: '{}', stderr: '' })), /reference of another case \(case-a\)/);
	// A reference from another Editorial endpoint is not replaced by a new registration.
	await writeFile(join(config.caseDir, 'data', 'editorial-case.json'), JSON.stringify({ case_ref: 'nr-case-b', title: 'case-b', editorial_origin: 'https://old.newsroom.example', client_case_id: 'case-b', confirmed: true }));
	await assert.rejects(ensureCaseRegistered(client, config, async () => ({ code: 0, stdout: '{}', stderr: '' })), /registered with another newsroom endpoint \(https:\/\/old\.newsroom\.example\)/);
	// An incomplete stored reference stops the case before any call.
	for (const stored of [{ case_ref: 'nr case b', editorial_origin: origin(newsroom.url), client_case_id: 'case-b' }, { case_ref: 'nr-case-b', client_case_id: 'case-b' }]) {
		await writeFile(join(config.caseDir, 'data', 'editorial-case.json'), JSON.stringify(stored));
		await assert.rejects(ensureCaseRegistered(client, config, async () => ({ code: 0, stdout: '{}', stderr: '' })), (caught: Error) => stopsTheNewsroomCase(caught) && /not a complete case reference/.test(caught.message));
	}
	assert.deepEqual(newsroom.calls, []);
});

test('a case is registered under an id the service issued and the case kept first; a registration whose answer was lost is confirmed, not repeated', async (t) => {
	const space = await workspace(t);
	const newsroom = await startFakeEditorial();
	t.after(() => newsroom.close());
	const env = newsroomEnv(space, [{ name: 'model', base_url: 'http://127.0.0.1:9/v1', model: 'm', inference: 'own' }], newsroom, { SPOTLIGHT_CASE_ID: 'case-a', SPOTLIGHT_CASE_TITLE: 'Acme payments' });
	const config = readConfig(env);
	await mkdir(join(config.caseDir, 'data'), { recursive: true });
	const client = new EditorialClient({ url: newsroom.url, token: newsroom.token, origins: [origin(newsroom.url)] });
	const kept: Array<Record<string, unknown>> = [];
	const runPackage: RunPackage = async (args, input) => {
		if (args[0] === 'register') {
			kept.push(input as Record<string, unknown>);
			await writeFile(join(config.caseDir, 'data', 'editorial-case.json'), JSON.stringify(input));
		}
		return { code: 0, stdout: '{}', stderr: '' };
	};

	const first = await ensureCaseRegistered(client, config, runPackage);

	const id = first.reference.case_ref;
	assert.deepEqual(newsroom.calls.map((call) => [call.tool, call.args]), [['create_ids', { count: 1 }], ['register_case', { case_id: id, case_name: 'Acme payments' }]]);
	// Kept before the service was asked to register it, then confirmed.
	assert.deepEqual(kept.map((reference) => [reference.case_ref, reference.confirmed]), [[id, false], [id, true]]);
	assert.equal(first.registered, true);

	// The answer to register_case was lost: the case holds the id, unconfirmed.
	await writeFile(join(config.caseDir, 'data', 'editorial-case.json'), JSON.stringify({ ...kept[0] }));
	const resumed = await ensureCaseRegistered(client, config, runPackage);
	assert.deepEqual([resumed.reference.case_ref, resumed.reference.confirmed, resumed.registered], [id, true, false]);
	assert.equal(newsroom.callsOf('register_case').length, 1);

	// A confirmed case calls nothing.
	const before = newsroom.calls.length;
	await ensureCaseRegistered(client, config, runPackage);
	assert.equal(newsroom.calls.length, before);
});

test('the harness learns which tools the service offers from its list', async (t) => {
	const newsroom = await startFakeEditorial({ unlisted: ['traverse', 'coverage'] });
	t.after(() => newsroom.close());
	const client = new EditorialClient({ url: newsroom.url, token: newsroom.token, origins: [origin(newsroom.url)] });
	assert.deepEqual([await client.offers('search_knowledge'), await client.offers('traverse')], [true, false]);
	assert.equal(newsroom.requests.filter((request) => request.method === 'tools/list').length, 1);
});

test('a token copied with surrounding whitespace is sent trimmed, as it was validated', async (t) => {
	const newsroom = await startFakeEditorial({});
	t.after(() => newsroom.close());
	const config = { editorial: { url: newsroom.url, tokenEnv: 'EDITORIAL_TOKEN' }, newsroomOrigins: [origin(newsroom.url)] };
	const client = editorialClient(config as never, { EDITORIAL_TOKEN: `  ${newsroom.token}\n` }, []);
	await client!.call('search_knowledge', { query: 'Acme' });
	assert.ok(newsroom.requests.every((request) => request.authorization === `Bearer ${newsroom.token}`));
});

// ── Evidence files ──

// The fixture batch cites one evidence file and one derivative of it.
async function cited(caseDir: string): Promise<{ original: { ref: string; sha256: string }; derivative: { ref: string; sha256: string } }> {
	const batch = JSON.parse(await readFile(join(caseDir, 'data', 'knowledge-batch.json'), 'utf8')) as { evidence: Array<{ content_ref: string; content_sha256: string; derivatives: Array<{ content_ref: string; content_sha256: string }> }> };
	const [evidence] = batch.evidence;
	return { original: { ref: evidence.content_ref, sha256: evidence.content_sha256 }, derivative: { ref: evidence.derivatives[0].content_ref, sha256: evidence.derivatives[0].content_sha256 } };
}

const submissionRecord = async (caseDir: string) => JSON.parse(await readFile(join(caseDir, 'data', 'newsroom-submission.json'), 'utf8').catch(() => '{}')) as { state?: string; integrity_failures?: Array<{ check: string; reason: string }> };

// The request the case builds, changed before it is sent.
const editingRequest = (runPackage: RunPackage, edit: (request: Record<string, unknown>) => void): RunPackage => async (args, input) => {
	const result = await runPackage(args, input);
	if (args[0] === 'request' && result.code === 0) {
		const out = args[args.indexOf('--out') + 1];
		const built = JSON.parse(await readFile(out, 'utf8')) as { request: Record<string, unknown> };
		edit(built.request);
		await writeFile(out, JSON.stringify(built));
	}
	return result;
};

test('Submit uploads the cited files the case lacks before it records the submission; a rerun after a refused batch finds them held and uploads nothing', async (t) => {
	let uploadsWhenSent = -1;
	const { caseDir, runPackage, client, caseRef, newsroom } = await submittable(t, {
		start_case_review: (args, index) => (index === 0 ? { rejected: ['claims[0]: the newsroom refuses this claim'] } : stored(args)),
	}, { onCall: (tool) => void (tool === 'start_case_review' && uploadsWhenSent < 0 && (uploadsWhenSent = newsroom.uploads.length)) });
	const files = await cited(caseDir);

	const refused = await submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true });

	assert.equal(refused.state, 'blocked');
	assert.deepEqual(newsroom.callsOf('prepare_evidence_upload'), [{ case_id: caseRef, digests: [files.original.sha256, files.derivative.sha256] }]);
	assert.deepEqual(
		newsroom.uploads.map(({ caseId, sha256, fileName, status }) => ({ caseId, sha256, fileName, status })).sort((a, b) => a.sha256.localeCompare(b.sha256)),
		[{ caseId: caseRef, sha256: files.original.sha256, fileName: 'filing.bin', status: 204 }, { caseId: caseRef, sha256: files.derivative.sha256, fileName: 'filing.txt', status: 204 }].sort((a, b) => a.sha256.localeCompare(b.sha256)),
	);
	assert.equal(uploadsWhenSent, 2, 'both files were up before the batch was sent');

	const outcome = await submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true });

	assert.equal(outcome.state, 'submitted');
	assert.equal(newsroom.callsOf('prepare_evidence_upload').length, 2, 'the rerun checks again');
	assert.equal(newsroom.uploads.length, 2, 'and uploads nothing');
});

test('an upload the service fails partway stops the case with nothing recorded; the rerun uploads only the files still missing', async (t) => {
	let down = true;
	let derivative = '';
	const { caseDir, runPackage, client, caseRef, newsroom } = await submittable(t, {}, { upload: (upload) => (down && upload.sha256 === derivative ? 'unavailable' : undefined) });
	const files = await cited(caseDir);
	derivative = files.derivative.sha256;

	await assert.rejects(submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true }),
		(caught: Error) => stopsTheNewsroomCase(caught) && !(caught instanceof EditorialCredentialError) && /HTTP 503: The file store is unavailable/.test(caught.message));
	assert.equal(await pendingSubmission(runPackage, caseDir), false, 'no intent is recorded');
	assert.deepEqual(await submissionRecord(caseDir), {});
	assert.deepEqual(newsroom.callsOf('start_case_review'), []);
	assert.equal(newsroom.uploads.length, 2, 'a 503 is not retried');
	down = false;

	const outcome = await submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true });

	assert.equal(outcome.state, 'submitted');
	assert.deepEqual(newsroom.uploads.slice(2).map((upload) => [upload.sha256, upload.status]), [[derivative, 204]], 'only the missing file is sent');
});

test('an evidence file the journalist must fix blocks the batch before anything is recorded, naming the file; a corrected submission then goes through', async (t) => {
	let mode: (index: number) => UploadRefusal | undefined = () => undefined;
	const { caseDir, runPackage, client, caseRef, newsroom } = await submittable(t, {}, { upload: (_upload, index) => mode(index) });
	const files = await cited(caseDir);
	const blockedWith = async (pattern: RegExp, run: RunPackage = runPackage) => {
		const outcome = await submitCase({ client, caseRef, caseDir, runPackage: run, openReview: async () => true });
		assert.equal(outcome.state, 'blocked');
		const { errors } = outcome as { errors: string[] };
		assert.ok(errors.some((error) => pattern.test(error)), errors.join('\n'));
		const record = await submissionRecord(caseDir);
		assert.equal(record.state, 'blocked');
		assert.ok(record.integrity_failures!.every((failure) => failure.check === 'evidence_file'));
		assert.equal(await pendingSubmission(runPackage, caseDir), false);
		assert.deepEqual(newsroom.callsOf('start_case_review'), []);
	};
	// Changing a cited file in the case revokes the member's request (the
	// Investigation gate digest covers it), so these batches cite what the case
	// does not hold instead.
	const citing = (contentRef: string, digest: string) => editingRequest(runPackage, (request) => {
		const [evidence] = request.evidence as Array<{ derivatives: Array<Record<string, unknown>> }>;
		Object.assign(evidence.derivatives[0], { content_ref: contentRef, content_sha256: digest });
	});

	// Local checks: nothing is asked or sent.
	await blockedWith(/^evidence file research\/filing\.txt: its SHA-256 does not match the one the batch records/, citing(files.derivative.ref, 'e'.repeat(64)));
	await blockedWith(/^evidence file research\/gone\.txt: it is not in the case folder/, citing('research/gone.txt', files.derivative.sha256));
	const outside = join(caseDir, '..', 'outside.txt');
	await writeFile(outside, await readFile(join(caseDir, files.derivative.ref)));
	await symlink(outside, join(caseDir, 'research', 'link.txt'));
	const elsewhere = /: it is not in the case's research\/ or evidence\/ folder, and only evidence files are sent/;
	await blockedWith(new RegExp(`^evidence file research/link\\.txt${elsewhere.source}`), citing('research/link.txt', files.derivative.sha256));
	await blockedWith(new RegExp(`^evidence file \\.\\./outside\\.txt${elsewhere.source}`), citing('../outside.txt', files.derivative.sha256));
	// The journalist's material is never sent, even when a batch cites it.
	await mkdir(join(caseDir, 'intake', 'interviews'), { recursive: true });
	await writeFile(join(caseDir, 'intake', 'interviews', 'source.txt'), await readFile(join(caseDir, files.derivative.ref)));
	await blockedWith(new RegExp(`^evidence file intake/interviews/source\\.txt${elsewhere.source}`), citing('intake/interviews/source.txt', files.derivative.sha256));
	await mkdir(join(caseDir, 'research', 'folder.txt'));
	await blockedWith(/^evidence file research\/folder\.txt: it is not a regular file/, citing('research/folder.txt', files.derivative.sha256));
	await blockedWith(/^evidence file research\/filing\.txt: the batch records no valid SHA-256/, citing(files.derivative.ref, 'NOT-A-DIGEST'));
	assert.equal(newsroom.uploads.length, 0);
	assert.deepEqual(newsroom.callsOf('prepare_evidence_upload'), []);

	// The service's refusals of the file itself.
	mode = () => 'too_large';
	await blockedWith(/: the newsroom refused it as too large: The upload is larger than 52428800 bytes\.; shrink it/);
	mode = () => 'digest_mismatch';
	await blockedWith(/: the newsroom received other bytes than were sent: The uploaded bytes do not match the digest\.; submit again/);
	const before = newsroom.uploads.length;
	mode = () => 'bad_name';
	await blockedWith(/: the newsroom refused the upload request: String should match pattern; report it to the newsroom/);
	assert.deepEqual(newsroom.uploads.slice(before).map((upload) => upload.fileName === null).sort(), [false, false, true, true], 'each file was sent once with its name and once without');

	// A name the service refuses once is sent without it.
	const first = newsroom.uploads.length;
	mode = (index) => (index === first ? 'bad_name' : undefined);
	const outcome = await submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true });
	assert.equal(outcome.state, 'submitted');
	assert.deepEqual(newsroom.uploads.slice(first).map((upload) => upload.status).sort(), [204, 204, 422]);
	assert.equal(newsroom.files.get(caseRef)?.size, 2);
});

test('a file over the newsroom\'s upload limit is refused before anything is sent', async (t) => {
	const { caseDir, runPackage, client, caseRef, newsroom } = await submittable(t, {}, { maxUploadBytes: 10 });
	const outcome = await submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true });
	assert.equal(outcome.state, 'blocked');
	assert.match((outcome as { errors: string[] }).errors.join('\n'), /^evidence file research\/filing\.bin: it is [\d.]+ MB, over the newsroom's limit of 0\.0 MB; shrink it/m);
	assert.equal(newsroom.uploads.length, 0);
});

test('a service failure during uploads stops the case with nothing recorded; a dropped connection or a 400 is retried once; a refused member is a sign-in problem', async (t) => {
	let mode: (index: number) => UploadRefusal | undefined = () => undefined;
	const { caseDir, runPackage, client, caseRef, newsroom } = await submittable(t, {}, { upload: (_upload, index) => mode(index) });
	const stops = async (pattern: RegExp, credential = false) => {
		const from = newsroom.uploads.length;
		await assert.rejects(submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true }),
			(caught: Error) => stopsTheNewsroomCase(caught) && (caught instanceof EditorialCredentialError) === credential && pattern.test(caught.message));
		assert.equal(await pendingSubmission(runPackage, caseDir), false);
		assert.deepEqual(await submissionRecord(caseDir), {});
		return newsroom.uploads.slice(from);
	};

	mode = () => 'not_found';
	await stops(/HTTP 404: Case not found\.\): the case's registration here does not match/);
	mode = () => 'access_denied';
	await stops(/refused access to this case's evidence \(HTTP 403: You do not have access to this case\.\)/);
	mode = () => 'unavailable';
	await stops(/HTTP 503/);
	mode = () => 'disconnected';
	assert.equal((await stops(/HTTP 400/)).length, 4, 'each file is sent twice');
	mode = () => 'dropped';
	assert.equal((await stops(/could not be reached/)).length, 4, 'each file is sent twice');
	mode = () => 'not_a_member';
	await stops(/no longer valid/, true);
	assert.deepEqual(newsroom.callsOf('start_case_review'), []);

	// One failed attempt per file is retried.
	const first = newsroom.uploads.length;
	mode = (index) => (index === first ? 'dropped' : index === first + 1 ? 'disconnected' : undefined);
	const outcome = await submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true });
	assert.equal(outcome.state, 'submitted');
	assert.equal(newsroom.files.get(caseRef)?.size, 2);
});

test('a token refused on an upload, with no way to renew it, stops as a sign-in problem', async (t) => {
	const { caseDir, runPackage, client, caseRef, newsroom } = await submittable(t, {}, { onCall: (tool) => void (tool === 'prepare_evidence_upload' && newsroom.revoke()) });
	await assert.rejects(submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true }), (caught: Error) => caught instanceof EditorialCredentialError);
	assert.ok(newsroom.uploads.length > 0 && newsroom.uploads.every((upload) => upload.status === 401));
	assert.equal(await pendingSubmission(runPackage, caseDir), false);
});

test('a batch that cites files is not sent to a newsroom without the evidence tool; one that cites none is sent without it', async (t) => {
	const { caseDir, runPackage, client, caseRef, newsroom } = await submittable(t, {}, { unlisted: ['prepare_evidence_upload'] });
	await assert.rejects(submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true }),
		(caught: Error) => stopsTheNewsroomCase(caught) && caught.message.startsWith('the newsroom does not support evidence upload yet'));
	assert.equal(await pendingSubmission(runPackage, caseDir), false);
	assert.deepEqual(await submissionRecord(caseDir), {});

	const withoutFiles = editingRequest(runPackage, (request) => void delete request.evidence);
	const outcome = await submitCase({ client, caseRef, caseDir, runPackage: withoutFiles, openReview: async () => true });
	assert.equal(outcome.state, 'submitted');
	assert.deepEqual(newsroom.callsOf('prepare_evidence_upload'), []);
	assert.equal(newsroom.uploads.length, 0);
});

test('a batch citing more files than the newsroom checks at once is blocked, not sent', async (t) => {
	const { caseDir, runPackage, client, caseRef, newsroom } = await submittable(t, {});
	const many = editingRequest(runPackage, (request) => {
		request.evidence = Array.from({ length: 10_001 }, (_, n) => ({ content_ref: `research/${n}.txt`, content_sha256: n.toString(16).padStart(64, '0') }));
	});
	const outcome = await submitCase({ client, caseRef, caseDir, runPackage: many, openReview: async () => true });
	assert.equal(outcome.state, 'blocked');
	assert.match((outcome as { errors: string[] }).errors[0], /cites 10001 evidence files, more than the 10000/);
	assert.deepEqual(newsroom.callsOf('prepare_evidence_upload'), []);
	assert.equal(await pendingSubmission(runPackage, caseDir), false);
});

test('an answer to prepare_evidence_upload outside the contract, or a refusal, stops the case with nothing sent', async (t) => {
	let answer: (digests: string[]) => Record<string, unknown> = () => ({});
	const { caseDir, runPackage, client, caseRef, newsroom } = await submittable(t, { prepare_evidence_upload: (args) => answer(args.digests as string[]) as ReturnType<typeof answer> });
	const check = (digests: string[], present: unknown = false) => digests.map((sha256) => ({ sha256, is_present: present }));
	const outside: Array<(digests: string[]) => Record<string, unknown>> = [
		(digests) => ({ files: check(digests), max_upload_bytes: 1000 }),
		(digests) => ({ file_checks: check(digests.slice(1)), max_upload_bytes: 1000 }),
		(digests) => ({ file_checks: [...check(digests), ...check(digests.slice(0, 1))], max_upload_bytes: 1000 }),
		(digests) => ({ file_checks: [...check(digests), ...check(['f'.repeat(64)])], max_upload_bytes: 1000 }),
		(digests) => ({ file_checks: check(digests, 'no'), max_upload_bytes: 1000 }),
		(digests) => ({ file_checks: check(digests) }),
		(digests) => ({ file_checks: check(digests), max_upload_bytes: 0 }),
	];
	for (const each of outside) {
		answer = each;
		await assert.rejects(submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true }),
			(caught: Error) => stopsTheNewsroomCase(caught) && /prepare_evidence_upload: the Editorial MCP answered outside the contract/.test(caught.message));
	}
	answer = () => ({ isError: true, text: 'Case not found' });
	await assert.rejects(submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true }),
		(caught: Error) => stopsTheNewsroomCase(caught) && /would not check this case's evidence files: prepare_evidence_upload: Case not found/.test(caught.message));
	assert.equal(newsroom.uploads.length, 0);
	assert.equal(await pendingSubmission(runPackage, caseDir), false);
});

// Eight more evidence files in research/, cited by the request (new files do
// not change the digest the member's request is bound to).
async function moreFiles(caseDir: string, runPackage: RunPackage, count: number): Promise<{ run: RunPackage; digests: string[] }> {
	const digests: string[] = [];
	const extra: Array<{ content_ref: string; content_sha256: string }> = [];
	for (let n = 0; n < count; n += 1) {
		const text = `extra evidence ${n}\n`;
		await writeFile(join(caseDir, 'research', `extra-${n}.txt`), text);
		const digest = createHash('sha256').update(text).digest('hex');
		digests.push(digest);
		extra.push({ content_ref: `research/extra-${n}.txt`, content_sha256: digest });
	}
	return { digests, run: editingRequest(runPackage, (request) => void (request.evidence as unknown[]).push(...extra)) };
}

test('uploads run at most four at a time; after the first failure no new upload starts, the running ones finish, and a service failure outweighs a file to fix', async (t) => {
	let mode: (sha256: string) => UploadRefusal | undefined = () => undefined;
	const { caseDir, runPackage, client, caseRef, newsroom } = await submittable(t, {}, { uploadDelayMs: 40, upload: (upload) => mode(upload.sha256) });
	const { run, digests } = await moreFiles(caseDir, runPackage, 8);
	const total = digests.length + 2;

	// The first file sent is refused as too large: the three running beside it finish, the rest wait for a rerun.
	mode = () => (newsroom.uploads.length === 0 ? 'too_large' : undefined);
	const blocked = await submitCase({ client, caseRef, caseDir, runPackage: run, openReview: async () => true });
	assert.equal(blocked.state, 'blocked');
	assert.equal(newsroom.mostUploadsAtOnce, 4);
	assert.ok(newsroom.uploads.length >= 4 && newsroom.uploads.length < total, `${newsroom.uploads.length} of ${total} were sent`);
	assert.ok(newsroom.uploads.filter((upload) => upload.status === 413).length >= 1);

	// A file to fix and a service failure in the same run: the run stops, nothing is recorded as blocked.
	const sent = new Set(newsroom.uploads.filter((upload) => upload.status === 204).map((upload) => upload.sha256));
	const waiting = digests.filter((digest) => !sent.has(digest));
	mode = (sha256) => (sha256 === waiting[0] ? 'too_large' : sha256 === waiting[1] ? 'unavailable' : undefined);
	await assert.rejects(submitCase({ client, caseRef, caseDir, runPackage: run, openReview: async () => true }), (caught: Error) => stopsTheNewsroomCase(caught) && /HTTP 503/.test(caught.message));
	assert.equal((await submissionRecord(caseDir)).state, 'blocked', 'the earlier refusal stands; nothing new is recorded');

	mode = () => undefined;
	const outcome = await submitCase({ client, caseRef, caseDir, runPackage: run, openReview: async () => true });
	assert.equal(outcome.state, 'submitted');
	assert.equal(newsroom.files.get(caseRef)?.size, total);
	assert.ok(newsroom.mostUploadsAtOnce <= 4);
});

test('a refusal message carrying the token or a newsroom address reaches the outcome and the case without either', async (t) => {
	let origin = '';
	const { caseDir, runPackage, client, caseRef, newsroom } = await submittable(t, {}, {
		upload: () => ({ status: 413, body: { code: 'upload_too_large', message: `too large for Bearer newsroom-editorial-token-123, see ${origin}/cases/x/review?cap=secret-capability` } }),
	});
	origin = new URL(newsroom.url).origin;
	const outcome = await submitCase({ client, caseRef, caseDir, runPackage, openReview: async () => true });
	assert.equal(outcome.state, 'blocked');
	const written = JSON.stringify(outcome) + (await readFile(join(caseDir, 'data', 'newsroom-submission.json'), 'utf8'));
	assert.ok(!written.includes('newsroom-editorial-token-123'), written);
	assert.ok(!written.includes('secret-capability'), written);
	assert.match(written, /\[address removed\]/);
});
