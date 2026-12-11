// newsroom-release.ts, run as a subscription host's agent would run it: the
// test entry (test-support/newsroom-release-under-test.ts: the same `main`,
// with a file token store, test ports and a stand-in browser opener) against
// the fake Editorial service in OAuth mode, on a case whose newsroom
// reference is confirmed. The sign-in itself is newsroom-submit.test.ts's;
// here a stored sign-in is used. The selection rules are
// editorial-release.test.ts's; here the exit codes, the outcome, the receipt,
// and no secret or review address anywhere but the opener.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { storeAccount } from './editorial-auth.ts';
import { CaseRecordError } from './editorial.ts';
import { Usage } from './newsroom-command.ts';
import { checkCaseCanRecord } from './newsroom-release.ts';
import { CHECKOUT_ROOT } from './roles.ts';
import { FAKE_CLIENT_ID, fakeClaim, fakeEvent, fakeMembership, fakeStoryArc, ref, startFakeEditorial } from './test-support/fake-editorial.ts';
import type { FakeEditorial } from './test-support/fake-editorial.ts';
import { FileBackend } from './test-support/file-store.ts';
import { newsroomEnv, workspace } from './test-support/launch.ts';

const SOURCE = join(CHECKOUT_ROOT, 'harness', 'pi', 'src');
const COMMAND = join(SOURCE, 'newsroom-release.ts');
const UNDER_TEST = join(SOURCE, 'test-support', 'newsroom-release-under-test.ts');
const LAUNCHER_TOKEN = 'launcher-static-token-never-used';
const PROXY_VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'NODE_USE_ENV_PROXY'];
const CASE = '00000000-0000-4000-8000-00000000c0de';
const C1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const E1 = 'aaaaaaaa-0000-4000-8000-000000000011';
const A1 = 'aaaaaaaa-0000-4000-8000-000000000021';

type Run = { code: number; stdout: string; stderr: string };

function run(args: string[], env: Record<string, string>): Promise<Run> {
	const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !PROXY_VARIABLES.includes(name)));
	const child = spawn(process.execPath, [UNDER_TEST, ...args], { env: { ...base, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
	let stdout = '';
	let stderr = '';
	child.stdout.on('data', (chunk) => (stdout += chunk));
	child.stderr.on('data', (chunk) => (stderr += chunk));
	return new Promise((finished) => child.on('close', (code) => finished({ code: code ?? 1, stdout, stderr })));
}

type Prepared = {
	caseDir: string;
	env: Record<string, string>;
	opened(): string[];
	// Everything the run could have written a secret into.
	written(result: Run, opener?: boolean): Promise<string>;
};

// A case whose newsroom reference is confirmed (`registered`), on a service
// that holds it, with a stored sign-in.
async function prepared(t: TestContext, newsroom: FakeEditorial, registered = true): Promise<Prepared> {
	const space = await workspace(t);
	const caseDir = join(space.casesRoot, 'case-a');
	await mkdir(join(caseDir, 'data'), { recursive: true });
	const storeFile = join(space.root, 'sign-in-store.json');
	const openerLog = join(space.root, 'opener.log');
	const env: Record<string, string> = {
		...newsroomEnv(space, [], { url: newsroom.url, token: LAUNCHER_TOKEN }),
		SPOTLIGHT_EDITORIAL_MCP_CLIENT_ID: FAKE_CLIENT_ID,
		SPOTLIGHT_TEST_STORE: storeFile,
		SPOTLIGHT_TEST_OPENER_LOG: openerLog,
		SPOTLIGHT_TEST_SIGN_IN_PORTS: '1',
	};
	await new FileBackend(storeFile).set(storeAccount(newsroom.oauth!.resource, FAKE_CLIENT_ID), newsroom.oauth!.issueRefreshToken());
	if (registered) {
		const reference = { case_ref: CASE, title: 'Case A', editorial_origin: new URL(newsroom.url).origin, client_case_id: 'case-a', confirmed: true };
		await new Promise<void>((done, fail) => {
			const child = execFile(join(CHECKOUT_ROOT, 'scripts', 'spotlight-python'), [join(CHECKOUT_ROOT, 'scripts', 'newsroom-package.py'), 'register', caseDir], { env: { ...process.env, SPOTLIGHT_CONFIG: env.SPOTLIGHT_CONFIG } }, (error) => (error ? fail(error) : done()));
			child.stdin!.end(JSON.stringify(reference));
		});
	}
	return {
		caseDir,
		env,
		opened: () => (existsSync(openerLog) ? readFileSync(openerLog, 'utf8').split('\n').filter(Boolean).flatMap((line) => (JSON.parse(line) as { args: string[] }).args) : []),
		async written(result, opener = true) {
			const parts = [result.stdout, result.stderr, opener && existsSync(openerLog) ? readFileSync(openerLog, 'utf8') : ''];
			for (const entry of await readdir(caseDir, { recursive: true, withFileTypes: true })) {
				if (entry.isFile()) parts.push(await readFile(join(entry.parentPath, entry.name), 'utf8'));
			}
			return parts.join('\n');
		},
	};
}

async function newsroomWith(t: TestContext, cases = [CASE]): Promise<FakeEditorial> {
	const newsroom = await startFakeEditorial({ oauth: {}, reviewOnOrigin: true, cases });
	t.after(() => newsroom.close());
	newsroom.admit(CASE, {
		claims: [fakeClaim(C1, 1, 'Acme paid Doe.')],
		events: [fakeEvent(E1, 1, 'paid Doe')],
		story_arcs: [fakeStoryArc(A1, 1, 'Acme and its board')],
		claim_event_memberships: [fakeMembership('aaaaaaaa-0000-4000-8000-000000000041', 1, ref('claim', C1), ref('event', E1))],
	});
	return newsroom;
}

async function assertNoSecret(newsroom: FakeEditorial, at: Prepared, result: Run): Promise<void> {
	const written = await at.written(result);
	for (const secret of [...newsroom.oauth!.secrets, LAUNCHER_TOKEN]) assert.ok(!written.includes(secret), `a secret (${secret.slice(0, 14)}…) was written out`);
	assert.ok(!(await at.written(result, false)).includes('review-capability-secret'), 'the review address reaches the opener and nothing else');
	assert.ok(newsroom.requests.every((request) => !request.authorization?.includes(LAUNCHER_TOKEN)), 'the launcher\'s token is never sent');
}

const outcomeOf = (result: Run) => JSON.parse(result.stdout) as Record<string, unknown>;

test('--list, then --all, then --all again: exit 0 each time; the release is staged once, its receipt written, its page opened, and nothing else holds a secret or the review address', async (t) => {
	const newsroom = await newsroomWith(t);
	const at = await prepared(t, newsroom);

	const listed = await run([at.caseDir, '--list'], at.env);
	assert.equal(listed.code, 0, listed.stderr);
	assert.deepEqual((outcomeOf(listed).roots as Array<{ id: string }>).map((root) => root.id), [C1, E1, A1]);
	assert.deepEqual(at.opened(), []);

	const stagedRun = await run([at.caseDir, '--all'], at.env);
	assert.equal(stagedRun.code, 0, stagedRun.stderr);
	const staged = outcomeOf(stagedRun);
	assert.equal(staged.state, 'staged');
	assert.equal(staged.review_opened, true);
	assert.deepEqual(at.opened(), [newsroom.reviewUrl]);
	const receipt = JSON.parse(await readFile(join(at.caseDir, String(staged.receipt)), 'utf8')) as Record<string, unknown>;
	assert.deepEqual([receipt.release_id, receipt.status, receipt.digest], [staged.release_id, 'pending', staged.digest]);
	assert.deepEqual(await readdir(join(at.caseDir, 'receipts')), [`release-${String(staged.release_id)}.json`]);
	await assertNoSecret(newsroom, at, stagedRun);

	const again = await run([at.caseDir, '--all'], at.env);
	assert.equal(again.code, 0, again.stderr);
	assert.deepEqual([outcomeOf(again).state, outcomeOf(again).release_id], ['already_pending', staged.release_id]);
	assert.equal(newsroom.releases.size, 1);
	assert.equal(at.opened().length, 2);
	assert.ok(!existsSync(join(at.caseDir, 'data', 'ingestion.json')), 'the ingest marker is not touched');
});

test('exit 3: another release pending, a selection refused, a case never registered, a case the newsroom does not know; nothing is staged', async (t) => {
	const newsroom = await newsroomWith(t);
	const at = await prepared(t, newsroom);
	assert.equal((await run([at.caseDir, '--select', A1], at.env)).code, 0);

	const other = await run([at.caseDir, '--select', C1, E1], at.env);
	assert.equal(other.code, 3, other.stderr);
	assert.deepEqual(outcomeOf(other).only_in_request, [C1, E1].sort());

	newsroom.decide([...newsroom.releases.keys()][0], 'rejected');
	const refused = await run([at.caseDir, '--select', E1], at.env);
	assert.equal(refused.code, 3, refused.stderr);
	assert.match((outcomeOf(refused).reasons as string[])[0], new RegExp(`add claim ${C1}`));

	const never = await prepared(t, newsroom, false);
	const unregistered = await run([never.caseDir, '--list'], never.env);
	assert.equal(unregistered.code, 3);
	assert.match((outcomeOf(unregistered).reasons as string[])[0], /never registered with the newsroom/);

	const elsewhere = await newsroomWith(t, []);
	const unknown = await prepared(t, elsewhere);
	const calls = newsroom.calls.length;
	const lost = await run([unknown.caseDir, '--all'], unknown.env);
	assert.equal(lost.code, 3, lost.stderr);
	assert.match(lost.stderr, /^newsroom-release: get_case_knowledge: no such case/);
	assert.equal(elsewhere.releases.size, 0);
	assert.equal(newsroom.calls.length, calls);
	assert.equal(newsroom.releases.size, 1);
});

test('exit 2 on a wrong argument, before anything is sent; exit 5 when the service cannot be reached', async (t) => {
	const newsroom = await newsroomWith(t);
	const at = await prepared(t, newsroom);
	for (const args of [[], [at.caseDir], [at.caseDir, '--list', '--all'], [at.caseDir, '--select'], [at.caseDir, '--select', 'claim-1'], [at.caseDir, '--all', C1], [`${at.caseDir}-typo`, '--list']]) {
		const wrong = await run(args, at.env);
		assert.equal(wrong.code, 2, `${args.join(' ')}: ${wrong.stderr}`);
		assert.match(wrong.stderr, /^newsroom-release: (usage|--select takes record IDs|\S+ is not a case folder)/);
		assert.equal(wrong.stdout, '');
	}
	assert.deepEqual(newsroom.requests, []);

	const closed = await new Promise<number>((done) => {
		const server = createServer();
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address() as AddressInfo;
			server.close(() => done(port));
		});
	});
	const down = await run([at.caseDir, '--list'], { ...at.env, SPOTLIGHT_EDITORIAL_MCP_URL: `http://127.0.0.1:${closed}/mcp` });
	assert.equal(down.code, 2, 'the case belongs to the other endpoint');
	const unreachable = await prepared(t, { ...newsroom, url: `http://127.0.0.1:${closed}/mcp` } as FakeEditorial);
	const failed = await run([unreachable.caseDir, '--list'], unreachable.env);
	assert.equal(failed.code, 5, failed.stderr);
});

test('exit 2, with nothing sent, when the case could not record a release: an install not in newsroom mode, a receipts entry that is not a folder; --list, which records nothing, still runs', async (t) => {
	const newsroom = await newsroomWith(t);
	const solo = await prepared(t, newsroom);
	writeFileSync(solo.env.SPOTLIGHT_CONFIG, JSON.stringify({ knowledge_destination: { mode: 'solo' } }));
	const blocked = await prepared(t, newsroom);
	writeFileSync(join(blocked.caseDir, 'receipts'), '');
	for (const [at, args, reason] of [
		[solo, ['--all'], /not in newsroom mode/],
		[blocked, ['--select', C1], /receipts in the case is not a folder/],
	] as const) {
		const result = await run([at.caseDir, ...args], at.env);
		assert.equal(result.code, 2, result.stderr);
		assert.match(result.stderr, /^newsroom-release: this case cannot record a release, so nothing was sent: /);
		assert.match(result.stderr, reason);
		assert.equal(result.stdout, '');
	}
	assert.deepEqual(newsroom.requests, []);
	assert.equal(newsroom.releases.size, 0);
	assert.deepEqual([...solo.opened(), ...blocked.opened()], []);
	const listed = await run([blocked.caseDir, '--list'], blocked.env);
	assert.equal(listed.code, 0, listed.stderr);
	assert.equal(newsroom.releases.size, 0);
});

test('a review page that cannot be opened leaves the release pending (exit 0) with a notice pointing to the newsroom\'s home page', async (t) => {
	const newsroom = await newsroomWith(t);
	const at = await prepared(t, newsroom);
	const result = await run([at.caseDir, '--select', C1], { ...at.env, SPOTLIGHT_TEST_OPENER: 'fail' });
	assert.equal(result.code, 0, result.stderr);
	const outcome = outcomeOf(result);
	assert.deepEqual([outcome.state, outcome.review_opened], ['staged', false]);
	assert.match(String(outcome.notice), new RegExp(`home page, ${new URL(newsroom.url).origin}/,`));
	await assertNoSecret(newsroom, at, result);
});

test('the case check: a refusal by the package script is a usage error (exit 2) with its reason, capped; a check that did not run to an answer stops the case (exit 5)', async () => {
	const answering = (code: number, stderr: string) => async () => ({ code, stdout: '', stderr });
	await checkCaseCanRecord(answering(0, ''), '/case');
	const long = 'x'.repeat(2000);
	await assert.rejects(checkCaseCanRecord(answering(2, `newsroom-package: refused: ${long}\n`), '/case'), (error: Error) =>
		error instanceof Usage && error.message === `this case cannot record a release, so nothing was sent: ${'x'.repeat(500)}`);
	for (const runPackage of [
		answering(2, 'usage: newsroom-package.py ...\nnewsroom-package.py: error: unrecognized arguments'),
		answering(1, 'Traceback (most recent call last):\n  ...\nKeyError: refused'),
		answering(127, 'spotlight-python: refused: this install has no usable Python'),
		async () => { throw new Error('spawn ENOENT'); },
	]) {
		await assert.rejects(checkCaseCanRecord(runPackage, '/case'), (error: Error) =>
			error instanceof CaseRecordError && /^the case could not check that it can record a release: /.test(error.message));
	}
});

test('newsroom-release.ts runs on Node built-ins and local files alone, through everything it imports', () => {
	const seen = new Set<string>();
	const packages: string[] = [];
	const follow = (file: string) => {
		if (seen.has(file)) return;
		seen.add(file);
		const source = readFileSync(file, 'utf8');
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
	assert.deepEqual([...seen].map((file) => file.slice(CHECKOUT_ROOT.length + 1)).sort(), [
		'harness/pi/src/editorial-auth.ts',
		'harness/pi/src/editorial-release.ts',
		'harness/pi/src/editorial.ts',
		'harness/pi/src/log.ts',
		'harness/pi/src/newsroom-command.ts',
		'harness/pi/src/newsroom-release.ts',
		'harness/review/case-bridge.mjs',
		'harness/review/session.mjs',
	]);
});
