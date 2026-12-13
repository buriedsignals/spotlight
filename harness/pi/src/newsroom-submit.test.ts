// newsroom-submit.ts, the Submit step for a runtime without the Pi launcher,
// run as a subscription host's agent would run it: one command that signs in
// to the newsroom itself. The end-to-end cases spawn the test entry
// (test-support/newsroom-submit-under-test.ts: the same `main`, with a file
// token store, test ports and a stand-in browser opener) against the fake
// Editorial service in OAuth mode. After each, no secret the service issued
// is anywhere the run wrote. No network, no real keychain, no real browser.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { KEYCHAIN_PROBE_SERVICE, KeychainBackend, MAX_STORED_TOKEN_BYTES, PersistentStore, SIGN_IN_URL_PREFIX, storeAccount } from './editorial-auth.ts';
import { FAKE_CLIENT_ID, followSignIn, startFakeEditorial } from './test-support/fake-editorial.ts';
import type { FakeEditorial, UploadRefusal } from './test-support/fake-editorial.ts';
import { FileBackend } from './test-support/file-store.ts';
import { caseAtIngest, newsroomEnv, requestNewsroomIngest, workspace } from './test-support/launch.ts';
import type { Workspace } from './test-support/launch.ts';
import { CHECKOUT_ROOT } from './roles.ts';

const SOURCE = join(CHECKOUT_ROOT, 'harness', 'pi', 'src');
const COMMAND = join(SOURCE, 'newsroom-submit.ts');
const UNDER_TEST = join(SOURCE, 'test-support', 'newsroom-submit-under-test.ts');
// The launcher's variable: this command must neither read nor send it.
const LAUNCHER_TOKEN = 'launcher-static-token-never-used';
const PROXY_VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'NODE_USE_ENV_PROXY'];

type Run = { code: number; stdout: string; stderr: string };
type Running = { done: Promise<Run>; signInAddress(): Promise<string>; stderr(): string };

function start(caseDir: string, env: Record<string, string>, entry = UNDER_TEST): Running {
	// The tests' own shell may be proxied; the cases set what they need.
	const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !PROXY_VARIABLES.includes(name)));
	const child = spawn(process.execPath, [entry, caseDir], { env: { ...base, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
	let stdout = '';
	let stderr = '';
	child.stdout.on('data', (chunk) => (stdout += chunk));
	child.stderr.on('data', (chunk) => (stderr += chunk));
	const done = new Promise<Run>((finished) => child.on('close', (code) => finished({ code: code ?? 1, stdout, stderr })));
	return {
		done,
		stderr: () => stderr,
		async signInAddress() {
			for (let waited = 0; waited < 30_000; waited += 20) {
				const line = stderr.split('\n').slice(0, -1).find((each) => each.startsWith(SIGN_IN_URL_PREFIX));
				if (line) return line.slice(SIGN_IN_URL_PREFIX.length);
				if (child.exitCode !== null) break;
				await new Promise((tick) => setTimeout(tick, 20));
			}
			throw new Error(`no sign-in address was printed; stderr:\n${stderr}`);
		},
	};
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

async function occupy(t: TestContext, port: number): Promise<Server> {
	const server = createServer((_request, response) => response.writeHead(404).end());
	await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
	t.after(() => new Promise((done) => server.close(done)));
	return server;
}

type Prepared = {
	space: Workspace;
	caseDir: string;
	env: Record<string, string>;
	ports: number[];
	// The test file store the runs share, and the stored sign-in in it.
	storeFile: string;
	stored(): Promise<string | undefined>;
	store(token: string): Promise<void>;
	// What the stand-in browser opener was asked to open.
	opened(): string[];
	// Everything the run could have written a secret into, the store aside;
	// `opener: false` leaves out what the browser opener was given.
	written(run: Run, opener?: boolean): Promise<string>;
};

// A case whose member requested ingestion, and the environment of a host
// agent's shell. `shared`: another case's store, for a later or concurrent run.
async function prepared(t: TestContext, newsroom: { url: string; oauth?: FakeEditorial['oauth'] }, shared?: Prepared): Promise<Prepared> {
	const space = await workspace(t);
	const storeFile = shared?.storeFile ?? join(space.root, 'sign-in-store.json');
	const openerLog = join(space.root, 'opener.log');
	const packageEnvLog = join(space.root, 'package-env.log');
	// scripts/spotlight-python runs $SPOTLIGHT_PYTHON: a wrapper that records
	// the environment newsroom-package.py was given.
	const python = process.env.SPOTLIGHT_PYTHON ?? (existsSync(join(CHECKOUT_ROOT, '.venv', 'bin', 'python')) ? join(CHECKOUT_ROOT, '.venv', 'bin', 'python') : 'python3');
	const wrapper = join(space.root, 'recording-python');
	writeFileSync(wrapper, `#!/bin/sh\nenv >> "${packageEnvLog}"\nexec "${python}" "$@"\n`);
	chmodSync(wrapper, 0o755);
	const ports = shared?.ports ?? (await freePorts(2));
	const env = {
		...newsroomEnv(space, [], { url: newsroom.url, token: LAUNCHER_TOKEN }),
		SPOTLIGHT_EDITORIAL_MCP_CLIENT_ID: FAKE_CLIENT_ID,
		SPOTLIGHT_TEST_SIGN_IN_PORTS: ports.join(','),
		SPOTLIGHT_TEST_STORE: storeFile,
		SPOTLIGHT_TEST_OPENER_LOG: openerLog,
	};
	const caseDir = await caseAtIngest(space, ['--proposal']);
	await requestNewsroomIngest(caseDir, env);
	const account = () => storeAccount(newsroom.oauth?.resource ?? '', FAKE_CLIENT_ID);
	const backend = new FileBackend(storeFile);
	return {
		space,
		caseDir,
		env: { ...env, SPOTLIGHT_PYTHON: wrapper },
		ports,
		storeFile,
		stored: () => backend.get(account()),
		store: (token) => backend.set(account(), token),
		opened: () => (existsSync(openerLog) ? readFileSync(openerLog, 'utf8').split('\n').filter(Boolean).flatMap((line) => (JSON.parse(line) as { args: string[] }).args) : []),
		async written(run, opener = true) {
			const parts = [run.stdout, run.stderr, opener && existsSync(openerLog) ? readFileSync(openerLog, 'utf8') : '', existsSync(packageEnvLog) ? readFileSync(packageEnvLog, 'utf8') : ''];
			for (const entry of await readdir(caseDir, { recursive: true, withFileTypes: true })) {
				if (entry.isFile()) parts.push(await readFile(join(entry.parentPath, entry.name), 'utf8').catch(() => ''));
			}
			return parts.join('\n');
		},
	};
}

// The search after every case: no code, access token or refresh token the
// service issued, and not the launcher's token, in stdout, stderr, the case's
// files, the opener's arguments and environment, or the package script's
// environment. The review address is the member's capability: it reaches the
// opener and nothing else.
async function assertNoSecret(newsroom: FakeEditorial, at: Prepared, run: Run): Promise<void> {
	const written = await at.written(run);
	for (const secret of [...newsroom.oauth!.secrets, LAUNCHER_TOKEN]) assert.ok(!written.includes(secret), `a secret (${secret.slice(0, 14)}…) was written out`);
	assert.ok(!(await at.written(run, false)).includes('review-capability-secret'), 'the review address reaches the opener and nothing else');
	assert.ok(newsroom.requests.every((request) => !request.authorization?.includes(LAUNCHER_TOKEN)), 'the launcher\'s token is never sent');
}

const caseFiles = async (caseDir: string) => (await readdir(caseDir, { recursive: true })).sort();
const outcomeOf = (run: Run) => JSON.parse(run.stdout) as { state: string; batch_id: string; review_opened: boolean; notice?: string };
const SUBMIT_CALLS = ['create_ids', 'register_case', 'create_ids', 'create_ids', 'prepare_evidence_upload', 'start_case_review', 'get_knowledge_batch_info'];

async function newsroomWithSignIn(t: TestContext, more: Parameters<typeof startFakeEditorial>[0] = {}): Promise<FakeEditorial> {
	const newsroom = await startFakeEditorial({ oauth: {}, reviewOnOrigin: true, ...more });
	t.after(() => newsroom.close());
	return newsroom;
}

test('1–2. the first run prints the sign-in address before it waits, one browser sign-in lets it register the case, send the batch and record the receipts; a later run opens no browser', async (t) => {
	const newsroom = await newsroomWithSignIn(t);
	const first = await prepared(t, newsroom);

	const running = start(first.caseDir, first.env);
	const address = await running.signInAddress();
	// Printed and flushed before any callback could be served, and before anything is sent.
	assert.deepEqual(newsroom.calls, []);
	assert.equal(newsroom.oauth!.authorizations, 0);
	assert.equal(new URL(address).searchParams.get('redirect_uri'), `http://127.0.0.1:${first.ports[0]}/callback`);
	assert.equal((await followSignIn(address)).text, 'Signed in. You can close this tab.\n');
	const sent = await running.done;

	assert.equal(sent.code, 0, sent.stderr);
	const outcome = outcomeOf(sent);
	assert.deepEqual([outcome.state, outcome.review_opened, outcome.notice], ['submitted', true, undefined]);
	assert.deepEqual(newsroom.calls.map((call) => call.tool), SUBMIT_CALLS);
	assert.deepEqual(newsroom.staged, [outcome.batch_id]);
	// The batch's evidence file and its derivative went up first, signed in like the MCP calls.
	assert.deepEqual(newsroom.uploads.map((upload) => [upload.fileName, upload.status]).sort(), [['filing.bin', 204], ['filing.txt', 204]]);
	assert.deepEqual((await readdir(join(first.caseDir, 'receipts'))).sort(), [`review-status-${outcome.batch_id}.json`, `submission-${outcome.batch_id}.json`]);
	assert.equal(JSON.parse(await readFile(join(first.caseDir, 'data', 'ingestion.json'), 'utf8')).status, 'completed');
	assert.match(sent.stderr, /SPOTLIGHT_SIGN_IN_URL: \S+\nnewsroom-submit: a browser was opened for the newsroom sign-in\. Use the address above only if no sign-in page appeared/);
	// The opener got the sign-in address, then the review page; the review address is nowhere else.
	assert.deepEqual(first.opened(), [address, newsroom.reviewUrl]);
	const kept = await first.stored();
	assert.ok(kept && newsroom.oauth!.accepts(kept), 'the sign-in is kept for later runs');
	await assertNoSecret(newsroom, first, sent);

	// A rerun on the submitted case signs in to nothing and sends nothing.
	const calls = newsroom.calls.length;
	const again = await start(first.caseDir, first.env).done;
	assert.equal(again.code, 0, again.stderr);
	assert.deepEqual(JSON.parse(again.stdout), { state: 'already_submitted', batch_id: outcome.batch_id });
	assert.match(again.stderr, /already submitted \(batch \S+\); nothing was sent/);
	assert.ok(!again.stderr.includes(SIGN_IN_URL_PREFIX), again.stderr);
	assert.equal(newsroom.calls.length, calls);
	assert.deepEqual(first.opened(), [address, newsroom.reviewUrl]);

	// A later run, on another case, within the refresh lifetime.
	const second = await prepared(t, newsroom, first);
	const later = await start(second.caseDir, second.env).done;
	assert.equal(later.code, 0, later.stderr);
	assert.ok(!later.stderr.includes(SIGN_IN_URL_PREFIX), later.stderr);
	assert.equal(newsroom.oauth!.authorizations, 1, 'no second browser sign-in');
	assert.deepEqual(second.opened(), [newsroom.reviewUrl]);
	assert.equal(outcomeOf(later).state, 'submitted');
	const rotated = await second.stored();
	assert.ok(rotated && rotated !== kept && newsroom.oauth!.accepts(rotated));
	await assertNoSecret(newsroom, second, later);
});

test('3. an access token the service expires mid-run is refreshed on the 401 and the run continues', async (t) => {
	const newsroom = await newsroomWithSignIn(t, {
		// The service forgets every access token just before it answers register_case.
		onCall: (tool) => {
			if (tool === 'register_case') newsroom.oauth!.expireAccessTokens();
		},
	});
	const at = await prepared(t, newsroom);
	await at.store(newsroom.oauth!.issueRefreshToken());

	const run = await start(at.caseDir, at.env).done;

	assert.equal(run.code, 0, run.stderr);
	assert.equal(outcomeOf(run).state, 'submitted');
	// The refresh at the start, and the one after the 401.
	assert.deepEqual(newsroom.oauth!.grants, ['refresh_token', 'refresh_token']);
	assert.equal(newsroom.oauth!.authorizations, 0);
	assert.equal(newsroom.requests.filter((request) => request.method === 'refused').length, 1);
	const kept = await at.stored();
	assert.ok(kept && newsroom.oauth!.accepts(kept));
	await assertNoSecret(newsroom, at, run);
});

test('4. a revoked stored sign-in costs one browser sign-in, and the new one replaces it', async (t) => {
	const newsroom = await newsroomWithSignIn(t);
	const at = await prepared(t, newsroom);
	const dead = newsroom.oauth!.issueRefreshToken();
	await at.store(dead);
	newsroom.oauth!.revokeRefreshTokens();

	const running = start(at.caseDir, at.env);
	await followSignIn(await running.signInAddress());
	const run = await running.done;

	assert.equal(run.code, 0, run.stderr);
	assert.deepEqual(newsroom.oauth!.grants, ['refresh_token', 'authorization_code']);
	assert.equal(newsroom.oauth!.authorizations, 1);
	const kept = await at.stored();
	assert.ok(kept && kept !== dead && newsroom.oauth!.accepts(kept));
	await assertNoSecret(newsroom, at, run);
});

test('5. a client ID the service rejects stops the run (exit 5) with the stored sign-in kept and the case untouched', async (t) => {
	const newsroom = await newsroomWithSignIn(t);
	const at = await prepared(t, newsroom);
	const kept = newsroom.oauth!.issueRefreshToken();
	await at.store(kept);
	newsroom.oauth!.set({ tokenFailure: 'invalid_client' });
	const before = await caseFiles(at.caseDir);

	const run = await start(at.caseDir, at.env).done;

	assert.equal(run.code, 5, run.stderr);
	assert.match(run.stderr, /rejected Spotlight's client ID\. Check SPOTLIGHT_EDITORIAL_MCP_CLIENT_ID, or try again shortly/);
	assert.equal(run.stdout, '');
	assert.equal(await at.stored(), kept);
	assert.ok(newsroom.oauth!.accepts(kept));
	assert.deepEqual(newsroom.calls, []);
	assert.deepEqual(await caseFiles(at.caseDir), before);
	await assertNoSecret(newsroom, at, run);
});

test('6. a denied sign-in, shown or remembered, stops the run (exit 4) with the hint, and the case is untouched', async (t) => {
	for (const consent of ['deny', 'silent-deny'] as const) {
		const newsroom = await newsroomWithSignIn(t, { oauth: { consent } });
		const at = await prepared(t, newsroom);
		const before = await caseFiles(at.caseDir);

		const running = start(at.caseDir, at.env);
		await followSignIn(await running.signInAddress());
		const run = await running.done;

		assert.equal(run.code, 4, run.stderr);
		assert.match(run.stderr, /newsroom refused the sign-in.*If no page appeared in the browser, an earlier Deny was remembered: clear the newsroom site's cookies in that browser, then run this again/);
		assert.ok(!/newsroom extension/.test(run.stderr));
		assert.deepEqual(newsroom.calls, []);
		assert.deepEqual(await caseFiles(at.caseDir), before);
		assert.equal(await at.stored(), undefined);
		await assertNoSecret(newsroom, at, run);
	}
});

test('7. a busy first port moves the sign-in to the fallback port; with both busy the run stops (exit 4)', async (t) => {
	const newsroom = await newsroomWithSignIn(t);
	const at = await prepared(t, newsroom);
	await occupy(t, at.ports[0]);

	const running = start(at.caseDir, at.env);
	const address = await running.signInAddress();
	assert.equal(new URL(address).searchParams.get('redirect_uri'), `http://127.0.0.1:${at.ports[1]}/callback`);
	await followSignIn(address);
	const run = await running.done;
	assert.equal(run.code, 0, run.stderr);
	await assertNoSecret(newsroom, at, run);

	const other = await prepared(t, newsroom);
	await occupy(t, other.ports[0]);
	await occupy(t, other.ports[1]);
	const before = await caseFiles(other.caseDir);
	const stopped = await start(other.caseDir, other.env).done;
	assert.equal(stopped.code, 4, stopped.stderr);
	assert.match(stopped.stderr, new RegExp(`ports ${other.ports[0]} and ${other.ports[1]} on this computer are in use`));
	assert.ok(!stopped.stderr.includes(SIGN_IN_URL_PREFIX));
	assert.deepEqual(await caseFiles(other.caseDir), before);
});

test('8. a sign-in nobody completes stops the run (exit 4) with the case unchanged', async (t) => {
	const newsroom = await newsroomWithSignIn(t);
	const at = await prepared(t, newsroom);
	const before = await caseFiles(at.caseDir);

	const run = await start(at.caseDir, { ...at.env, SPOTLIGHT_TEST_SIGN_IN_TIMEOUT_MS: '400' }).done;

	assert.equal(run.code, 4, run.stderr);
	assert.match(run.stderr, /nobody completed the newsroom sign-in.*Nothing was sent\. If the browser showed an error page instead of a sign-in, the newsroom could not load Spotlight's client document: try again shortly/);
	assert.ok(run.stderr.includes(SIGN_IN_URL_PREFIX));
	assert.deepEqual(newsroom.calls, []);
	assert.deepEqual(await caseFiles(at.caseDir), before);
	await assertNoSecret(newsroom, at, run);
});

test('9. where the stored sign-in cannot be written (a sandboxed shell), the run signs in into memory and completes, and the stored sign-in is still valid afterwards', async (t) => {
	const newsroom = await newsroomWithSignIn(t);
	const at = await prepared(t, newsroom);
	const stored = newsroom.oauth!.issueRefreshToken();
	await at.store(stored);

	const running = start(at.caseDir, { ...at.env, SPOTLIGHT_TEST_STORE_READ_ONLY: '1' });
	await followSignIn(await running.signInAddress());
	const run = await running.done;

	assert.equal(run.code, 0, run.stderr);
	assert.equal(outcomeOf(run).state, 'submitted');
	assert.match(run.stderr, /this host cannot keep the newsroom sign-in.*each run asks for one browser sign-in\. Running the command outside the sandbox, with the keychain unlocked, avoids that/);
	assert.ok(!/token/i.test(run.stderr), 'the warning names no token');
	assert.equal(await at.stored(), stored);
	assert.ok(newsroom.oauth!.accepts(stored), 'the run did not spend the stored sign-in');
	assert.deepEqual(newsroom.oauth!.grants, ['authorization_code']);
	await assertNoSecret(newsroom, at, run);
});

test('10. two concurrent runs on one stored sign-in refresh it one at a time: no sign-in, no lost rotation, and the stored sign-in is valid afterwards', async (t) => {
	const newsroom = await newsroomWithSignIn(t);
	const a = await prepared(t, newsroom);
	const b = await prepared(t, newsroom, a);
	await a.store(newsroom.oauth!.issueRefreshToken());
	const release = newsroom.oauth!.holdRefresh();

	const runs = [start(a.caseDir, a.env), start(b.caseDir, b.env)];
	// One run holds the lock with its refresh in flight; the other waits for
	// the lock and sends nothing with the token the first is rotating.
	// Discovery comes before the lock, so two discovery requests mean both runs
	// have reached it: one holds it with its refresh held, the other waits.
	const discoveries = () => newsroom.requests.filter((request) => request.method === 'unauthenticated').length;
	for (let waited = 0; (newsroom.oauth!.grants.length === 0 || discoveries() < 2) && waited < 30_000; waited += 20) await new Promise((tick) => setTimeout(tick, 20));
	assert.equal(discoveries(), 2, 'both runs are past discovery');
	await new Promise((tick) => setTimeout(tick, 1_000));
	assert.deepEqual(newsroom.oauth!.grants, ['refresh_token'], 'one refresh at a time');
	assert.ok(existsSync(`${a.storeFile}.lock`), 'the lock is held while the refresh is in flight');
	release();
	const [first, second] = await Promise.all(runs.map((run) => run.done));

	assert.deepEqual([first.code, second.code], [0, 0], `${first.stderr}\n${second.stderr}`);
	assert.equal(newsroom.oauth!.authorizations, 0, 'neither run had to sign in');
	assert.ok(![first, second].some((run) => run.stderr.includes(SIGN_IN_URL_PREFIX)));
	// Each run refreshed the token the store held when it got the lock.
	assert.deepEqual(newsroom.oauth!.grants, ['refresh_token', 'refresh_token']);
	const kept = await a.stored();
	assert.ok(kept && newsroom.oauth!.accepts(kept), 'the last rotation is the one stored');
	assert.equal(newsroom.staged.length, 2);
	await assertNoSecret(newsroom, a, first);
	await assertNoSecret(newsroom, b, second);
});

test('11. a review page that cannot be opened does not hold the submission: the run completes and points the member to the newsroom\'s home page; the receipt says the page was not opened, not that it was refused', async (t) => {
	const newsroom = await newsroomWithSignIn(t);
	const at = await prepared(t, newsroom);

	// The opener fails for the sign-in too: the printed address is what works.
	const running = start(at.caseDir, { ...at.env, SPOTLIGHT_TEST_OPENER: 'fail' });
	await followSignIn(await running.signInAddress());
	const run = await running.done;

	assert.equal(run.code, 0, run.stderr);
	const outcome = outcomeOf(run);
	assert.deepEqual([outcome.state, outcome.review_opened], ['submitted', false]);
	assert.match(run.stderr, /no browser could be opened from here\. Open the address above in a browser to sign in/);
	const home = `${new URL(newsroom.url).origin}/`;
	assert.equal(outcome.notice, `the case was submitted, but the review page could not be opened in a browser from here. Open the newsroom's home page, ${home}, and open this case's review from the case list there.`);
	const receipt = JSON.parse(await readFile(join(at.caseDir, 'receipts', `submission-${outcome.batch_id}.json`), 'utf8')) as { review_address?: string };
	assert.match(receipt.review_address ?? '', /^not opened: no browser could be started/);
	assert.equal(JSON.parse(await readFile(join(at.caseDir, 'data', 'ingestion.json'), 'utf8')).status, 'completed');
	await assertNoSecret(newsroom, at, run);
});

test('12. a forged callback with another state or issuer is ignored, and the sign-in still completes', async (t) => {
	const newsroom = await newsroomWithSignIn(t);
	const at = await prepared(t, newsroom);

	const running = start(at.caseDir, at.env);
	const address = new URL(await running.signInAddress());
	const callback = address.searchParams.get('redirect_uri')!;
	const state = address.searchParams.get('state')!;
	const forged = [
		`${callback}?code=attacker-code&state=not-the-state&iss=${encodeURIComponent(newsroom.oauth!.issuer)}`,
		`${callback}?error=access_denied&state=not-the-state&iss=${encodeURIComponent(newsroom.oauth!.issuer)}`,
		`${callback}?code=attacker-code&state=${state}&iss=${encodeURIComponent('https://elsewhere.example/')}`,
		`${callback}?error=access_denied&state=${state}`,
	];
	for (const request of forged) assert.equal((await fetch(request)).status, 400, request);
	await followSignIn(address.href);
	const run = await running.done;

	assert.equal(run.code, 0, run.stderr);
	assert.deepEqual(newsroom.oauth!.grants, ['authorization_code']);
	await assertNoSecret(newsroom, at, run);
});

test('13. a service that cannot be reached from a proxied shell stops the run (exit 5) with nothing sent and says what to change, for each cause', async (t) => {
	const [closed, proxy] = await freePorts(2);
	const at = await prepared(t, { url: `http://127.0.0.1:${closed}/mcp` });
	const before = await caseFiles(at.caseDir);

	// Node is not using the proxy the shell names.
	const unused = await start(at.caseDir, { ...at.env, HTTPS_PROXY: `http://127.0.0.1:${proxy}` }).done;
	assert.equal(unused.code, 5, unused.stderr);
	assert.match(unused.stderr, /reaches the network through a proxy, and Node is not using it: run the command as the case status gives it \(NODE_USE_ENV_PROXY=1 node harness\/pi\/src\/newsroom-submit\.ts \{CASE_DIR\}\) on Node 22\.21 or later, or run it outside the sandbox\. Nothing was sent/);

	// Node uses it, and the host does not get through.
	const blocked = await start(at.caseDir, { ...at.env, NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: `http://127.0.0.1:${proxy}`, NO_PROXY: '127.0.0.1' }).done;
	assert.equal(blocked.code, 5, blocked.stderr);
	assert.match(blocked.stderr, new RegExp(`Allow 127\\.0\\.0\\.1:${closed} in the sandbox's network settings, or run the command outside the sandbox\\. Nothing was sent`));

	for (const run of [unused, blocked]) assert.equal(run.stdout, '');
	assert.deepEqual(await caseFiles(at.caseDir), before);
	assert.ok(!existsSync(at.storeFile));
});

test('14. evidence upload outcomes: a file the journalist must fix exits 3 with the reasons and the case open; a service failure exits 5; a refused member exits 4; nothing is pending after any of them', async (t) => {
	let refusal: UploadRefusal | undefined;
	const newsroom = await newsroomWithSignIn(t, { upload: () => refusal });
	const at = await prepared(t, newsroom);
	await at.store(newsroom.oauth!.issueRefreshToken());
	const submission = () => JSON.parse(readFileSync(join(at.caseDir, 'data', 'newsroom-submission.json'), 'utf8')) as { state: string; integrity_failures: Array<{ check: string; reason: string }> };

	refusal = 'too_large';
	const fix = await start(at.caseDir, at.env).done;
	assert.equal(fix.code, 3, fix.stderr);
	const blocked = JSON.parse(fix.stdout) as { state: string; errors: string[] };
	assert.equal(blocked.state, 'blocked');
	assert.ok(blocked.errors.length > 0 && blocked.errors.every((error) => /^evidence file research\/filing\.(bin|txt): the newsroom refused it as too large/.test(error)), blocked.errors.join('\n'));
	assert.deepEqual([submission().state, submission().integrity_failures[0].check], ['blocked', 'evidence_file']);

	refusal = 'unavailable';
	const down = await start(at.caseDir, at.env).done;
	assert.equal(down.code, 5, down.stderr);
	assert.match(down.stderr, /newsroom-submit: the newsroom could not take an evidence file \(HTTP 503: The file store is unavailable\.\)/);

	refusal = 'not_a_member';
	const member = await start(at.caseDir, at.env).done;
	assert.equal(member.code, 4, member.stderr);
	assert.notEqual(submission().state, 'pending');
	assert.deepEqual(newsroom.callsOf('start_case_review'), []);

	refusal = undefined;
	const sent = await start(at.caseDir, at.env).done;
	assert.equal(sent.code, 0, sent.stderr);
	assert.equal(outcomeOf(sent).state, 'submitted');
	await assertNoSecret(newsroom, at, sent);
});

test('15. a newsroom without the evidence tool stops a batch that cites files (exit 5) and says so; an upload refused with an expired token renews it once and goes on', async (t) => {
	const without = await newsroomWithSignIn(t, { unlisted: ['prepare_evidence_upload'] });
	const at = await prepared(t, without);
	await at.store(without.oauth!.issueRefreshToken());
	const run = await start(at.caseDir, at.env).done;
	assert.equal(run.code, 5, run.stderr);
	assert.match(run.stderr, /newsroom-submit: the newsroom does not support evidence upload yet/);
	assert.ok(!existsSync(join(at.caseDir, 'data', 'newsroom-submission.json')), 'nothing is recorded');
	assert.equal(without.uploads.length, 0);

	// The service forgets every access token as it answers the presence check.
	const newsroom = await newsroomWithSignIn(t, { onCall: (tool) => void (tool === 'prepare_evidence_upload' && newsroom.oauth!.expireAccessTokens()) });
	const later = await prepared(t, newsroom);
	await later.store(newsroom.oauth!.issueRefreshToken());
	const renewed = await start(later.caseDir, later.env).done;
	assert.equal(renewed.code, 0, renewed.stderr);
	assert.deepEqual(newsroom.oauth!.grants, ['refresh_token', 'refresh_token'], 'one renewal for the uploads refused together');
	assert.deepEqual(newsroom.uploads.map((upload) => upload.status).sort(), [204, 204, 401, 401]);
	await assertNoSecret(newsroom, later, renewed);
});

// ── The command itself ───────────────────────────────────────────────────────

test('the command stops (exit 2) on a missing or invalid setting before anything is sent; the launcher\'s token and the test entry\'s variables have no effect on it', async (t) => {
	// A service with no sign-in metadata: the real command stops at discovery,
	// before it would touch the keychain or a port.
	const newsroom = await startFakeEditorial();
	t.after(() => newsroom.close());
	const space = await workspace(t);
	// A real case: the command reads its submission state before signing in.
	const caseDir = await caseAtIngest(space, ['--proposal']);
	const env = { ...newsroomEnv(space, [], newsroom), SPOTLIGHT_EDITORIAL_MCP_CLIENT_ID: FAKE_CLIENT_ID };
	const run = (changes: Record<string, string>, entry = COMMAND) => start(caseDir, { ...env, ...changes }, entry).done;

	const refusals: Array<[Record<string, string>, RegExp]> = [
		[{ SPOTLIGHT_EDITORIAL_MCP_CLIENT_ID: '' }, /SPOTLIGHT_EDITORIAL_MCP_CLIENT_ID must be Spotlight's client ID at the newsroom: an https address with a path/],
		[{ SPOTLIGHT_EDITORIAL_MCP_CLIENT_ID: 'http://newsroom.example/client.json' }, /SPOTLIGHT_EDITORIAL_MCP_CLIENT_ID must be/],
		[{ SPOTLIGHT_EDITORIAL_MCP_CLIENT_ID: 'https://newsroom.example' }, /SPOTLIGHT_EDITORIAL_MCP_CLIENT_ID must be/],
		[{ SPOTLIGHT_EDITORIAL_MCP_URL: '' }, /SPOTLIGHT_EDITORIAL_MCP_URL must be/],
		[{ SPOTLIGHT_EDITORIAL_MCP_URL: 'http://newsroom.example/mcp' }, /SPOTLIGHT_EDITORIAL_MCP_URL must be/],
		// Plain http would go through the proxy, sign-in included.
		[{ NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:9' }, /would send it through the proxy in HTTP_PROXY.*Add 127\.0\.0\.1 to NO_PROXY/],
	];
	for (const [changes, message] of refusals) {
		const refused = await run(changes);
		assert.equal(refused.code, 2, JSON.stringify(changes) + refused.stderr);
		assert.match(refused.stderr, message);
	}
	assert.deepEqual(newsroom.requests, [], 'nothing was sent');

	// The launcher's token (in this environment) does not sign the command in,
	// and the test entry's variables do not reach it: no test store appears.
	const store = join(space.root, 'ignored-store.json');
	const stopped = await run({ SPOTLIGHT_TEST_STORE: store, SPOTLIGHT_TEST_SIGN_IN_PORTS: '1,2', SPOTLIGHT_TEST_SIGN_IN_TIMEOUT_MS: '1', SPOTLIGHT_TEST_OPENER: 'fail' });
	assert.equal(stopped.code, 5, stopped.stderr);
	assert.match(stopped.stderr, /newsroom's sign-in is not set up as Spotlight expects/);
	assert.ok(newsroom.requests.length > 0 && newsroom.requests.every((request) => request.authorization === undefined), 'the launcher\'s token was not sent');
	assert.ok(!existsSync(store) && !existsSync(`${store}.lock`));
	assert.ok(!stopped.stderr.includes(newsroom.token));

	// The test entry refuses a service that is not on a loopback address.
	const real = await run({ SPOTLIGHT_EDITORIAL_MCP_URL: 'https://spotlight-service-staging.onrender.com/mcp', SPOTLIGHT_TEST_STORE: store }, UNDER_TEST);
	assert.equal(real.code, 2);
	assert.match(real.stderr, /runs only against an Editorial MCP on a loopback address/);
	assert.ok(!existsSync(store));
});

// Acceptance: the command needs no `npm install`.
test('newsroom-submit.ts runs on Node built-ins and local files alone, through everything it imports', () => {
	const seen = new Set<string>();
	const packages: string[] = [];
	const follow = (file: string) => {
		if (seen.has(file)) return;
		seen.add(file);
		const source = readFileSync(file, 'utf8');
		// Runtime imports: `import type` is erased, so it loads nothing.
		const specifiers = [
			...source.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^'";]*?\bfrom\s+['"]([^'"]+)['"]/gm),
			...source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm),
			...source.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g),
		].map((match) => match[1]);
		for (const specifier of specifiers) {
			if (specifier.startsWith('node:')) continue;
			if (!specifier.startsWith('.')) {
				packages.push(`${specifier} (in ${file})`);
				continue;
			}
			const target = resolve(dirname(file), specifier);
			assert.ok(existsSync(target), `${specifier} in ${file} is not a file`);
			follow(target);
		}
	};
	follow(COMMAND);
	assert.deepEqual(packages, []);
	const reached = [...seen].map((file) => file.slice(CHECKOUT_ROOT.length + 1)).sort();
	// The opener comes from the review server's parent side, through to its bridge.
	assert.deepEqual(reached, [
		'harness/pi/src/editorial-auth.ts',
		'harness/pi/src/editorial.ts',
		'harness/pi/src/log.ts',
		'harness/pi/src/newsroom-command.ts',
		'harness/pi/src/newsroom-submit.ts',
		'harness/review/case-bridge.mjs',
		'harness/review/session.mjs',
	]);
});

// ── The real macOS keychain ──────────────────────────────────────────────────
// Opt-in (SPOTLIGHT_TEST_REAL_KEYCHAIN=1, macOS): CI's macOS job runs these two
// by name and requires both to pass. They use a throwaway keychain file made
// for the test and deleted after it, never the login keychain.
const REAL_KEYCHAIN = process.platform === 'darwin' && process.env.SPOTLIGHT_TEST_REAL_KEYCHAIN === '1';

function throwawayKeychain(t: TestContext, directory: string): string {
	const path = join(directory, `spotlight-test-${randomBytes(4).toString('hex')}.keychain-db`);
	const password = randomBytes(12).toString('hex');
	const security = (...args: string[]) => execFileSync('/usr/bin/security', args, { stdio: 'ignore' });
	// Whether creating a keychain adds it to the user's search list varies; it is restored either way.
	const searchList = () => execFileSync('/usr/bin/security', ['list-keychains', '-d', 'user'], { encoding: 'utf8' }).split('\n').map((line) => line.trim().replace(/^"|"$/g, '')).filter(Boolean);
	const before = searchList();
	security('create-keychain', '-p', password, path);
	t.after(() => {
		try {
			security('delete-keychain', path);
		} catch {
			// already gone
		}
		if (JSON.stringify(searchList()) !== JSON.stringify(before)) security('list-keychains', '-d', 'user', '-s', ...before);
	});
	security('set-keychain-settings', path); // no auto-lock
	security('unlock-keychain', '-p', password, path);
	if (JSON.stringify(searchList()) !== JSON.stringify(before)) security('list-keychains', '-d', 'user', '-s', ...before);
	return path;
}

test('real keychain: the backend writes, reads back, rotates, compares before it deletes, probes, and refuses a token it cannot store safely; no secret is ever a security argument', { skip: !REAL_KEYCHAIN }, async (t) => {
	const space = await workspace(t);
	const keychain = throwawayKeychain(t, space.root);
	const launched: string[][] = [];
	const recording = ((file: string, args: string[], options: object) => (launched.push([file, ...args]), spawn(file, args, options))) as typeof spawn;
	const backend = new KeychainBackend({ keychain, spawn: recording });
	const account = storeAccount('http://127.0.0.1:8000/mcp/', FAKE_CLIENT_ID);
	// The size and shape of a Field Press refresh token (a JWT of 444 characters, recorded).
	const token = (seed: string) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(seed.repeat(40)).toString('base64url').slice(0, 380)}.${randomBytes(30).toString('base64url')}`;
	const [first, second] = [token('first'), token('second')];

	assert.equal(await backend.probe(), true);
	assert.equal(await backend.get(account), undefined);
	await backend.set(account, first);
	assert.equal(await backend.get(account), first);
	await backend.set(account, second);
	assert.equal(await backend.get(account), second, 'a rotated token replaces the old one');
	// The longest token the store takes, and one byte more.
	const longest = 'x'.repeat(MAX_STORED_TOKEN_BYTES);
	await backend.set(account, longest);
	assert.equal(await backend.get(account), longest);
	await assert.rejects(backend.set(account, `${longest}x`), /cannot be stored in the keychain safely/);
	await assert.rejects(backend.set(account, 'two words'), /cannot be stored in the keychain safely/);
	assert.equal(await backend.get(account), longest, 'a refused token changes nothing');
	await backend.set(account, second);

	// Compare before write, through the production store and its lock.
	const store = new PersistentStore(backend, { pollMs: 20 });
	const outcomes = await store.transact(account, async (stored, ops) => {
		assert.equal(stored, second);
		// Another run rotated the item meanwhile.
		await new KeychainBackend({ keychain }).set(account, first);
		return [await ops.remove(), await ops.save(token('third'))];
	});
	assert.deepEqual(outcomes, { value: ['changed', 'changed'] });
	assert.equal(await backend.get(account), first);
	assert.deepEqual(await store.transact(account, (_stored, ops) => ops.remove()), { value: 'saved' });
	assert.equal(await backend.get(account), undefined);
	assert.ok(!existsSync(backend.lockPath));
	assert.throws(() => execFileSync('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_PROBE_SERVICE, keychain], { stdio: 'ignore' }), 'no probe item is left');
	// The probe left nothing behind, and a keychain that is not there is not writable.
	assert.equal(await new KeychainBackend({ keychain: join(space.root, 'absent.keychain-db') }).probe(), false);

	assert.ok(launched.length > 10);
	for (const command of launched) assert.deepEqual(command, ['/usr/bin/security', '-i'], 'every command goes to stdin');
});

test('real keychain: CLI cases 1 and 2 through the keychain: the first run signs in once and stores the sign-in, the later run opens no browser', { skip: !REAL_KEYCHAIN }, async (t) => {
	const newsroom = await newsroomWithSignIn(t);
	const first = await prepared(t, newsroom);
	const keychain = throwawayKeychain(t, first.space.root);
	const account = storeAccount(newsroom.oauth!.resource, FAKE_CLIENT_ID);
	const stored = () => new KeychainBackend({ keychain }).get(account);

	const running = start(first.caseDir, { ...first.env, SPOTLIGHT_TEST_KEYCHAIN: keychain });
	await followSignIn(await running.signInAddress());
	const sent = await running.done;
	assert.equal(sent.code, 0, sent.stderr);
	assert.equal(outcomeOf(sent).state, 'submitted');
	const kept = await stored();
	assert.ok(kept && newsroom.oauth!.accepts(kept), 'the sign-in is in the keychain');
	assert.ok(!existsSync(first.storeFile), 'and nowhere else');
	await assertNoSecret(newsroom, first, sent);

	const second = await prepared(t, newsroom, first);
	const later = await start(second.caseDir, { ...second.env, SPOTLIGHT_TEST_KEYCHAIN: keychain }).done;
	assert.equal(later.code, 0, later.stderr);
	assert.ok(!later.stderr.includes(SIGN_IN_URL_PREFIX));
	assert.equal(newsroom.oauth!.authorizations, 1);
	const rotated = await stored();
	assert.ok(rotated && rotated !== kept && newsroom.oauth!.accepts(rotated));
	await assertNoSecret(newsroom, second, later);
});
