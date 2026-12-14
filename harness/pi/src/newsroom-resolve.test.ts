// newsroom-resolve.ts, run as a subscription host's agent would run it: the
// test entry (test-support/newsroom-resolve-under-test.ts: the same `main`,
// with a file token store, test ports and a stand-in browser opener) against
// the fake Editorial service in OAuth mode, on a case newsroom-submit.ts
// submitted, whose batch the fake then gives decision flags. Here the exit
// codes, the receipt, the case's fact-check left as it was, and no secret or
// review address anywhere but the opener; the request rules are
// editorial-resolve.test.ts's.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { storeAccount } from './editorial-auth.ts';
import { CaseRecordError } from './editorial.ts';
import { Usage } from './newsroom-command.ts';
import { checkCaseCanRecord, parseArgs, webResearchAllowed } from './newsroom-resolve.ts';
import { CHECKOUT_ROOT } from './roles.ts';
import { FAKE_CLIENT_ID, ref, startFakeEditorial } from './test-support/fake-editorial.ts';
import type { FakeEditorial, ToolAnswer } from './test-support/fake-editorial.ts';
import { FileBackend } from './test-support/file-store.ts';
import { caseAtIngest, newsroomEnv, requestNewsroomIngest, workspace } from './test-support/launch.ts';

const SOURCE = join(CHECKOUT_ROOT, 'harness', 'pi', 'src');
const COMMAND = join(SOURCE, 'newsroom-resolve.ts');
const UNDER_TEST = join(SOURCE, 'test-support', 'newsroom-resolve-under-test.ts');
const SUBMIT = join(SOURCE, 'test-support', 'newsroom-submit-under-test.ts');
const LAUNCHER_TOKEN = 'launcher-static-token-never-used';
const PROXY_VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'NODE_USE_ENV_PROXY'];
const F1 = 'ffffffff-0000-4000-8000-000000000001';
const F2 = 'ffffffff-0000-4000-8000-000000000002';

type Run = { code: number; stdout: string; stderr: string };

function run(entry: string, args: string[], env: Record<string, string>, input?: unknown): Promise<Run> {
	const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !PROXY_VARIABLES.includes(name)));
	const child = spawn(process.execPath, [entry, ...args], { env: { ...base, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
	let stdout = '';
	let stderr = '';
	child.stdout.on('data', (chunk) => (stdout += chunk));
	child.stderr.on('data', (chunk) => (stderr += chunk));
	child.stdin.end(input === undefined ? '' : typeof input === 'string' ? input : JSON.stringify(input));
	return new Promise((finished) => child.on('close', (code) => finished({ code: code ?? 1, stdout, stderr })));
}

// A newsroom whose answers a test may change: `behaviour[tool]`, given the
// newsroom, answers in place of its default.
type Behaviour = Partial<Record<string, (args: Record<string, unknown>, index: number, newsroom: FakeEditorial) => ToolAnswer>>;
async function newsroomWith(t: TestContext): Promise<{ newsroom: FakeEditorial; behaviour: Behaviour }> {
	const behaviour: Behaviour = {};
	let held: FakeEditorial | undefined;
	const tools = ['get_knowledge_batch_review', 'resolve_decision_flags', 'get_knowledge_batch_info', 'create_ids'];
	const handlers = Object.fromEntries(tools.map((tool) => [tool, (args: Record<string, unknown>, index: number) => (behaviour[tool] ?? ((given) => held!.serve(tool, given)))(args, index, held!)]));
	const newsroom = await startFakeEditorial({ oauth: {}, reviewOnOrigin: true, handlers });
	held = newsroom;
	t.after(() => newsroom.close());
	return { newsroom, behaviour };
}

type Prepared = {
	caseDir: string;
	env: Record<string, string>;
	batchId: string;
	opened(): string[];
	// The case's files, by path, as bytes.
	files(): Promise<Map<string, Buffer>>;
	// Everything the run could have written a secret into.
	written(result: Run, opener?: boolean): Promise<string>;
	resolve(args: string[], input?: unknown, env?: Record<string, string>): Promise<Run>;
};

// A case submitted to the newsroom with newsroom-submit.ts (`submit: false`:
// ingestion requested, never submitted), whose batch's one claim the
// newsroom's checks flagged twice: F1 saved as Amend with a note, F2 as
// Investigate further.
async function prepared(t: TestContext, newsroom: FakeEditorial, submit = true): Promise<Prepared> {
	const space = await workspace(t);
	const storeFile = join(space.root, 'sign-in-store.json');
	const openerLog = join(space.root, 'opener.log');
	const env: Record<string, string> = {
		...newsroomEnv(space, [], { url: newsroom.url, token: LAUNCHER_TOKEN }),
		SPOTLIGHT_EDITORIAL_MCP_CLIENT_ID: FAKE_CLIENT_ID,
		SPOTLIGHT_TEST_STORE: storeFile,
		SPOTLIGHT_TEST_OPENER_LOG: openerLog,
		SPOTLIGHT_TEST_SIGN_IN_PORTS: '1',
		...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
	};
	await new FileBackend(storeFile).set(storeAccount(newsroom.oauth!.resource, FAKE_CLIENT_ID), newsroom.oauth!.issueRefreshToken());
	const caseDir = await caseAtIngest(space, ['--proposal']);
	await requestNewsroomIngest(caseDir, env);
	let batchId = '';
	if (submit) {
		const submitted = await run(SUBMIT, [caseDir], env);
		assert.equal(submitted.code, 0, submitted.stderr);
		batchId = String((JSON.parse(submitted.stdout) as Record<string, unknown>).batch_id);
		const request = newsroom.callsOf('start_case_review').map((args) => args.request as Record<string, unknown>).find((each) => each.batch_id === batchId)!;
		const [claim] = request.claims as Array<{ id: string; version: number }>;
		assert.equal((request.assessments as unknown[]).length, 1, 'the fixture\'s one claim has one assessment');
		newsroom.caseReview(batchId, {
			checks: [{ id: 'eeeeeeee-0000-4000-8000-000000000001', input_refs: [ref('claim', claim.id, claim.version)], flags: [{ id: F1, code: 'partial_support', reason: 'Only one source.' }, { id: F2, code: 'date_mismatch', reason: 'The dates differ.' }] }],
		});
		newsroom.saveReview(batchId, { [F1]: { action: 'amend', reason: 'Lower the confidence' }, [F2]: { action: 'investigate_further' } });
	}
	// What the submit opened is not this command's.
	const openedBefore = existsSync(openerLog) ? readFileSync(openerLog, 'utf8').split('\n').filter(Boolean).length : 0;
	const files = async () => {
		const found = new Map<string, Buffer>();
		for (const entry of await readdir(caseDir, { recursive: true, withFileTypes: true })) {
			if (entry.isFile()) found.set(join(entry.parentPath, entry.name).slice(caseDir.length + 1), await readFile(join(entry.parentPath, entry.name)));
		}
		return found;
	};
	return {
		caseDir,
		env,
		batchId,
		opened: () => (existsSync(openerLog) ? readFileSync(openerLog, 'utf8').split('\n').filter(Boolean).slice(openedBefore).flatMap((line) => (JSON.parse(line) as { args: string[] }).args) : []),
		files,
		async written(result, opener = true) {
			const parts = [result.stdout, result.stderr, opener && existsSync(openerLog) ? readFileSync(openerLog, 'utf8') : ''];
			for (const bytes of (await files()).values()) parts.push(bytes.toString('utf8'));
			return parts.join('\n');
		},
		resolve: (args, input, extra = {}) => run(UNDER_TEST, [caseDir, ...args], { ...env, ...extra }, input),
	};
}

async function assertNoSecret(newsroom: FakeEditorial, at: Prepared, result: Run): Promise<void> {
	const written = await at.written(result);
	for (const secret of [...newsroom.oauth!.secrets, LAUNCHER_TOKEN]) assert.ok(!written.includes(secret), `a secret (${secret.slice(0, 14)}…) was written out`);
	assert.ok(!(await at.written(result, false)).includes('review-capability-secret'), 'the review address reaches the opener and nothing else');
	assert.ok(newsroom.requests.every((request) => !request.authorization?.includes(LAUNCHER_TOKEN)), 'the launcher\'s token is never sent');
}

const outcomeOf = (result: Run) => JSON.parse(result.stdout) as Record<string, unknown>;
const resolveCalls = (newsroom: FakeEditorial) => newsroom.callsOf('resolve_decision_flags').length;
const lower = (confidence: string, reason = 'Lowered: only one source') => ({
	decisions: [
		{ flag_id: F1, action: 'accept_with_amendments', reason, assessment: { confidence } },
		{ flag_id: F2, action: 'accept_with_reason', reason: 'The dates match the filing' },
	],
});
// The fixture's assessment's confidence now, and another to set.
const otherConfidence = (listed: Record<string, unknown>) => {
	const current = ((listed.flags as Array<Record<string, unknown>>)[0].assessments as Array<Record<string, unknown>>)[0].confidence;
	return current === 'low' ? 'medium' : 'low';
};

test('--list, then --send, then the same --send again: exit 0, 0, 3; one request applied, its receipt written, the page opened, fact-check.json byte for byte as it was, and no secret or review address anywhere else', async (t) => {
	const { newsroom } = await newsroomWith(t);
	const at = await prepared(t, newsroom);
	const before = await at.files();

	const listedRun = await at.resolve(['--list']);
	assert.equal(listedRun.code, 0, listedRun.stderr);
	const listed = outcomeOf(listedRun);
	assert.deepEqual([listed.state, listed.review_revision, listed.web_research], ['listed', 1, true]);
	assert.deepEqual((listed.flags as Array<Record<string, unknown>>).map((each) => [each.flag_id, each.disposition, each.actions]), [
		[F1, 'amend', ['accept_with_amendments']],
		[F2, 'investigate_further', ['exclude', 'accept_with_reason', 'accept_with_amendments']],
	]);
	assert.deepEqual(at.opened(), []);
	assert.deepEqual(await at.files(), before, '--list writes nothing');

	const decisions = lower(otherConfidence(listed));
	const sentRun = await at.resolve(['--send', '--revision', '1'], decisions);
	assert.equal(sentRun.code, 0, sentRun.stderr);
	const sent = outcomeOf(sentRun);
	assert.deepEqual([sent.state, sent.review_revision, sent.assessments_revised, sent.receipt_recorded, sent.receipt, sent.review_opened, sent.notice], ['resolved', 2, 1, true, 'receipts/resolution-2.json', true, undefined]);
	assert.deepEqual(at.opened(), [newsroom.reviewUrl]);
	const receipt = JSON.parse(await readFile(join(at.caseDir, 'receipts', 'resolution-2.json'), 'utf8')) as Record<string, unknown>;
	assert.deepEqual([receipt.batch_id, receipt.expected_revision, receipt.review_revision], [at.batchId, 1, 2]);
	assert.deepEqual(Object.keys(receipt.resolution_by_flag_id as object).sort(), [F1, F2]);
	// Only the receipt was added: data/fact-check.json and every other file are byte for byte as they were.
	const after = await at.files();
	assert.deepEqual([...after.keys()].filter((path) => !before.has(path)), ['receipts/resolution-2.json']);
	for (const [path, bytes] of before) assert.ok(after.get(path)?.equals(bytes), `${path} changed`);
	assert.ok(before.has('data/fact-check.json'));
	await assertNoSecret(newsroom, at, sentRun);

	// The same decisions again: the review moved, nothing is sent.
	const again = await at.resolve(['--send', '--revision', '1'], decisions);
	assert.equal(again.code, 3, again.stderr);
	assert.equal(outcomeOf(again).state, 'stale');
	assert.equal(resolveCalls(newsroom), 1);
	const relisted = outcomeOf(await at.resolve(['--list']));
	assert.deepEqual([relisted.flags, (relisted.resolved_by_agent as unknown[]).length, relisted.review_revision], [[], 2, 2]);
});

test('exit 2, with nothing sent: a wrong argument, decisions that are not JSON (before any sign-in), a decision the review does not allow, a case that cannot record the receipt; a case changed since it was submitted is 2 on --send and 3 on --list', async (t) => {
	const { newsroom } = await newsroomWith(t);
	const at = await prepared(t, newsroom);
	const requests = newsroom.requests.length;
	for (const args of [[], ['--list', '--send'], ['--send'], ['--send', '--revision'], ['--send', '--revision', 'one'], ['--send', '--revision', '-1'], ['--revision', '1', '--list']]) {
		const wrong = await at.resolve(args);
		assert.equal(wrong.code, 2, `${args.join(' ')}: ${wrong.stderr}`);
		assert.match(wrong.stderr, /^newsroom-resolve: (usage|--revision takes)/);
		assert.equal(wrong.stdout, '');
	}
	for (const input of ['', 'not json', { decisions: [{ flag_id: F1, action: 'accept_with_amendments', reason: '' }] }]) {
		const wrong = await at.resolve(['--send', '--revision', '1'], input);
		assert.equal(wrong.code, 2, wrong.stderr);
		assert.match(wrong.stderr, /^newsroom-resolve: nothing was sent: /);
	}
	assert.equal(newsroom.requests.length, requests, 'nothing reached the newsroom, not even a sign-in');

	const notAllowed = await at.resolve(['--send', '--revision', '1'], { decisions: [{ flag_id: F1, action: 'accept_with_reason', reason: 'Fine as is' }] });
	assert.equal(notAllowed.code, 2, notAllowed.stderr);
	assert.match(notAllowed.stderr, new RegExp(`^newsroom-resolve: nothing was sent: flag ${F1}: accept_with_reason is not allowed here; it allows accept_with_amendments`));

	if (process.platform !== 'win32' && process.getuid?.() !== 0) {
		chmodSync(join(at.caseDir, 'receipts'), 0o500);
		const blocked = await at.resolve(['--send', '--revision', '1'], lower('low'));
		chmodSync(join(at.caseDir, 'receipts'), 0o700);
		assert.equal(blocked.code, 2, blocked.stderr);
		assert.match(blocked.stderr, /^newsroom-resolve: this case cannot record a resolution, so nothing was sent: receipts in the case cannot be written/);
	}

	// The approved case changed since it was submitted.
	const findings = join(at.caseDir, 'data', 'findings.json');
	writeFileSync(findings, JSON.stringify({ ...JSON.parse(readFileSync(findings, 'utf8')), changed: true }));
	const changedSend = await at.resolve(['--send', '--revision', '1'], lower('low'));
	assert.equal(changedSend.code, 2, changedSend.stderr);
	assert.match(changedSend.stderr, /this case cannot record a resolution, so nothing was sent: this case's batch was never submitted to the newsroom, or the case changed since it was/);
	const changedList = await at.resolve(['--list']);
	assert.equal(changedList.code, 3, changedList.stderr);
	assert.match((outcomeOf(changedList).reasons as string[])[0], /never submitted to the newsroom, or the case changed since it was/);

	assert.equal(resolveCalls(newsroom), 0);
	assert.deepEqual(at.opened(), []);
	assert.deepEqual(resolutionReceipts(at), []);
});

test('exit 3 when nothing was applied (never submitted, refused, not_applied); exit 4 when the sign-in did not happen; exit 5 for a review answer outside the contract and for a lost answer the review could not be read after', async (t) => {
	const { newsroom, behaviour } = await newsroomWith(t);
	const never = await prepared(t, newsroom, false);
	for (const [args, input] of [[['--list']], [['--send', '--revision', '1'], lower('low')]] as const) {
		const result = await never.resolve([...args], input);
		assert.equal(result.code, 3, result.stderr);
		assert.deepEqual(outcomeOf(result).state, 'not_submitted');
		assert.match((outcomeOf(result).reasons as string[])[0], /^this case's batch was never submitted to the newsroom/);
	}
	assert.equal(newsroom.callsOf('get_knowledge_batch_review').length, 0);

	const at = await prepared(t, newsroom);
	const decisions = lower(otherConfidence(outcomeOf(await at.resolve(['--list']))));

	behaviour.resolve_decision_flags = () => ({ isError: true, text: 'Invalid flag resolution: the newsroom says no' });
	const refused = await at.resolve(['--send', '--revision', '1'], decisions);
	assert.equal(refused.code, 3, refused.stderr);
	assert.deepEqual(outcomeOf(refused), { state: 'refused', review_revision: 1, errors: ['Invalid flag resolution: the newsroom says no'] });

	behaviour.resolve_decision_flags = () => ({ httpStatus: 502 });
	const lost = await at.resolve(['--send', '--revision', '1'], decisions);
	assert.equal(lost.code, 3, lost.stderr);
	assert.equal(outcomeOf(lost).state, 'not_applied');
	assert.deepEqual([at.opened(), resolutionReceipts(at)], [[], []]);

	// No stored sign-in, and nobody signs in.
	const port = await new Promise<number>((done) => {
		const server = createServer();
		server.listen(0, '127.0.0.1', () => {
			const { port: free } = server.address() as AddressInfo;
			server.close(() => done(free));
		});
	});
	const unsigned = await at.resolve(['--list'], undefined, {
		SPOTLIGHT_TEST_STORE: join(dirname(at.env.SPOTLIGHT_CONFIG), 'empty-store.json'),
		SPOTLIGHT_TEST_SIGN_IN_PORTS: String(port),
		SPOTLIGHT_TEST_SIGN_IN_TIMEOUT_MS: '400',
	});
	assert.equal(unsigned.code, 4, unsigned.stderr);
	assert.match(unsigned.stderr, /nobody completed the newsroom sign-in/);

	behaviour.get_knowledge_batch_review = (args, _index, held) => ({ ...(held.serve('get_knowledge_batch_review', args) as Record<string, unknown>), approval_readiness: 'ready' });
	for (const [args, input] of [[['--list']], [['--send', '--revision', '1'], decisions]] as const) {
		const malformed = await at.resolve([...args], input);
		assert.equal(malformed.code, 5, malformed.stderr);
		assert.match(malformed.stderr, /^newsroom-resolve: get_knowledge_batch_review: the Editorial MCP answered outside the contract/);
	}

	// The newsroom applies the decisions and the answer is lost; the review cannot be read again.
	let reads = 0;
	behaviour.get_knowledge_batch_review = (args, _index, held) => ((reads += 1) === 1 ? held.serve('get_knowledge_batch_review', args) : { isError: true, text: 'Access denied' });
	behaviour.resolve_decision_flags = (args, _index, held) => (held.serve('resolve_decision_flags', args), { httpStatus: 502 });
	const unknown = await at.resolve(['--send', '--revision', '1'], decisions);
	assert.equal(unknown.code, 5, unknown.stderr);
	assert.match(unknown.stderr, /^newsroom-resolve: the newsroom's answer was lost and the review could not be read again, so the decisions may have been applied; list the flags again before deciding again/);
	assert.equal(unknown.stdout, '');
	assert.equal(resolveCalls(newsroom), 3);
	await assertNoSecret(newsroom, at, unknown);
});

test('applied with a receipt the case could not record and a page that did not open: exit 0, resolved, with both in the notice and the decisions never sent again', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
	const { newsroom, behaviour } = await newsroomWith(t);
	const at = await prepared(t, newsroom);
	const factCheck = readFileSync(join(at.caseDir, 'data', 'fact-check.json'));
	const decisions = lower(otherConfidence(outcomeOf(await at.resolve(['--list']))));
	// Once the case's check passed, the receipts folder can no longer be written.
	behaviour.resolve_decision_flags = (args, _index, held) => {
		chmodSync(join(at.caseDir, 'receipts'), 0o500);
		return held.serve('resolve_decision_flags', args);
	};
	const result = await at.resolve(['--send', '--revision', '1'], decisions, { SPOTLIGHT_TEST_OPENER: 'fail' }).finally(() => chmodSync(join(at.caseDir, 'receipts'), 0o700));
	assert.equal(result.code, 0, result.stderr);
	const outcome = outcomeOf(result);
	assert.deepEqual([outcome.state, outcome.receipt_recorded, outcome.receipt, outcome.review_opened], ['resolved', false, undefined, false]);
	assert.match(String(outcome.notice), /^The decisions were applied in the newsroom, but the case could not record its receipt \(.+\)\. Nothing needs to be sent again: the newsroom holds the decisions\./);
	assert.match(String(outcome.notice), new RegExp(`The decisions were applied, but the review page could not be opened in a browser from here\\. Open the newsroom's home page, ${new URL(newsroom.url).origin}/,`));
	assert.equal(review(newsroom, at).disposition_by_flag_id[F1].is_resolved_by_agent, true);
	assert.ok(readFileSync(join(at.caseDir, 'data', 'fact-check.json')).equals(factCheck));
	assert.equal(resolveCalls(newsroom), 1);
	await assertNoSecret(newsroom, at, result);
});

test('an add against the submitted case: exit 0, one new assessment of the flag\'s claim with an ID from create_ids and the model\'s provenance, its basis from --list, fact-check.json byte for byte as it was; create_ids failing is exit 5 with nothing sent', async (t) => {
	const { newsroom, behaviour } = await newsroomWith(t);
	const at = await prepared(t, newsroom);
	const before = await at.files();
	const listed = outcomeOf(await at.resolve(['--list']));
	const f2 = (listed.flags as Array<Record<string, unknown>>).find((each) => each.flag_id === F2)!;
	assert.equal(f2.addable, true);
	const basis = (f2.basis_candidates as Array<{ basis_id: string }>).slice(0, 1).map((each) => each.basis_id);
	assert.equal(basis.length, 1, 'the fixture\'s claim has a record a new assessment may rest on');
	const decisions = {
		model: 'test-model-1',
		decisions: [{ flag_id: F2, action: 'accept_with_amendments', reason: 'A second reading of the dates', add_assessment: { verdict: 'unverified', confidence: 'low', rationale: 'The dates differ between the two filings.', basis_ids: basis } }],
	};

	// The newsroom cannot issue the IDs: exit 5, nothing sent or written.
	behaviour.create_ids = () => ({ httpStatus: 503 });
	const failed = await at.resolve(['--send', '--revision', '1'], decisions);
	assert.equal(failed.code, 5, failed.stderr);
	assert.equal(failed.stdout, '');
	assert.equal(resolveCalls(newsroom), 0);
	delete behaviour.create_ids;

	const idsBefore = newsroom.callsOf('create_ids').length;
	const sentRun = await at.resolve(['--send', '--revision', '1'], decisions);
	assert.equal(sentRun.code, 0, sentRun.stderr);
	const sent = outcomeOf(sentRun);
	assert.deepEqual([sent.state, sent.review_revision, sent.assessments_revised, sent.receipt_recorded], ['resolved', 2, 0, true]);
	assert.deepEqual(newsroom.callsOf('create_ids').slice(idsBefore), [{ count: 1 }]);
	const [added] = sent.assessments_added as Array<{ assessment_id: string; flag_ids: string[] }>;
	assert.deepEqual(added.flag_ids, [F2]);
	const [request] = newsroom.callsOf('resolve_decision_flags').map((args) => args.request as Record<string, unknown>);
	const [change] = request.assessment_changes as Array<{ operation: string; assessment: Record<string, unknown> }>;
	const claimRef = newsroom.caseReviews.get(at.batchId)!.checks[0].input_refs[0];
	assert.deepEqual(change, {
		operation: 'add',
		assessment: {
			id: added.assessment_id,
			version: 1,
			provenance: { method: 'agent_candidate', model: 'test-model-1' },
			claim_ref: claimRef,
			verdict: 'unverified',
			confidence: 'low',
			rationale: 'The dates differ between the two filings.',
			verification_methods: [],
			basis_refs: change.assessment.basis_refs,
		},
	});
	assert.deepEqual((change.assessment.basis_refs as Array<{ id: { uuid: string } }>).map((each) => each.id.uuid), basis);
	assert.deepEqual(review(newsroom, at).amended_assessments.map((each) => each.id), [added.assessment_id]);
	// Only the receipt was added; data/fact-check.json and every other file are byte for byte as they were.
	const receipt = JSON.parse(await readFile(join(at.caseDir, 'receipts', 'resolution-2.json'), 'utf8')) as Record<string, unknown>;
	assert.deepEqual(receipt.assessment_changes, request.assessment_changes);
	const after = await at.files();
	assert.deepEqual([...after.keys()].filter((path) => !before.has(path)), ['receipts/resolution-2.json']);
	for (const [path, bytes] of before) assert.ok(after.get(path)?.equals(bytes), `${path} changed`);
	assert.ok(before.has('data/fact-check.json'));
	await assertNoSecret(newsroom, at, sentRun);
});

const resolutionReceipts = (at: Prepared) => (existsSync(join(at.caseDir, 'receipts')) ? readdirSync(join(at.caseDir, 'receipts')).filter((name) => name.startsWith('resolution-')) : []);
const review = (newsroom: FakeEditorial, at: Prepared) => newsroom.caseReviews.get(at.batchId)!.review!;

test('the arguments: a case folder, then --list or --send --revision N in either order', () => {
	const folder = join(CHECKOUT_ROOT, 'tests');
	assert.deepEqual(parseArgs([folder, '--list']), { caseDir: folder, mode: 'list' });
	assert.deepEqual(parseArgs([folder, '--send', '--revision', '0']), { caseDir: folder, mode: 'send', revision: 0 });
	assert.deepEqual(parseArgs([folder, '--revision', '12', '--send']), { caseDir: folder, mode: 'send', revision: 12 });
	for (const argv of [[], ['--list'], [folder], [folder, '--list', '--list'], [folder, '--send', '--revision', '1234567890'], [folder, '--send', '--revision', '1.5'], [`${folder}-typo`, '--list']]) {
		assert.throws(() => parseArgs(argv), Usage, argv.join(' '));
	}
});

test('web research: off for a sensitive run, a protected cases folder by name or by marker (also through a link) and a manifest in sensitive mode; on otherwise', async (t) => {
	const space = await workspace(t);
	const plain = join(space.root, 'cases', 'case-a');
	const named = join(space.root, 'cases_protected', 'case-b');
	const marked = join(space.root, 'marked', 'case-c');
	for (const folder of [plain, named, marked]) mkdirSync(folder, { recursive: true });
	writeFileSync(join(space.root, 'marked', '.spotlight-protected'), '');
	const linked = join(space.root, 'linked');
	mkdirSync(linked);
	symlinkSync(marked, join(linked, 'case-c'));
	const manifest = (frontmatter: string) => {
		const path = join(space.root, `AGENTS-${frontmatter.replace(/\W/g, '')}.md`);
		writeFileSync(path, `---\nname: spotlight\n${frontmatter}\n---\n# Contract\nsensitive: true\n`);
		return path;
	};
	const open = manifest('sensitive: false');
	const missing = join(space.root, 'no-such-manifest.md');

	assert.equal(webResearchAllowed(plain, {}, open), true);
	assert.equal(webResearchAllowed(plain, {}, missing), true);
	assert.equal(webResearchAllowed(plain, { SPOTLIGHT_SENSITIVE: 'false' }, open), true);
	for (const value of ['true', ' TRUE ', 'yes', '1']) assert.equal(webResearchAllowed(plain, { SPOTLIGHT_SENSITIVE: value }, open), false, value);
	assert.equal(webResearchAllowed(named, {}, open), false);
	assert.equal(webResearchAllowed(marked, {}, open), false);
	assert.equal(webResearchAllowed(join(linked, 'case-c'), {}, open), false, 'the link\'s target is in a protected folder');
	assert.equal(webResearchAllowed(plain, {}, manifest('sensitive: true')), false);
	assert.equal(webResearchAllowed(plain, { SPOTLIGHT_SENSITIVE: 'false' }, manifest('sensitive: true')), false, 'the setting only turns it on');
	// The checkout's own manifest by default.
	assert.equal(webResearchAllowed(plain, {}), !/^sensitive:\s*true\s*$/m.test(/^---\n([\s\S]*?)\n---/.exec(readFileSync(join(CHECKOUT_ROOT, 'AGENTS.md'), 'utf8'))?.[1] ?? ''));
});

test('the case check: its answer is the submitted batch; a refusal is a usage error (exit 2) with its reason, capped; a check that did not run to an answer stops the case (exit 5)', async () => {
	const answering = (code: number, stdout: string, stderr = '') => async () => ({ code, stdout, stderr });
	assert.equal(await checkCaseCanRecord(answering(0, JSON.stringify({ ok: true, batch_id: 'b-1' })), '/case'), 'b-1');
	const long = 'x'.repeat(2000);
	await assert.rejects(checkCaseCanRecord(answering(2, '', `newsroom-package: refused: ${long}\n`), '/case'), (error: Error) =>
		error instanceof Usage && error.message === `this case cannot record a resolution, so nothing was sent: ${'x'.repeat(500)}`);
	for (const runPackage of [
		answering(0, JSON.stringify({ ok: true })),
		answering(0, 'not json'),
		answering(2, '', 'usage: newsroom-package.py ...\nnewsroom-package.py: error: unrecognized arguments'),
		answering(1, '', 'Traceback (most recent call last):\n  ...\nKeyError: refused'),
		async () => { throw new Error('spawn ENOENT'); },
	]) {
		await assert.rejects(checkCaseCanRecord(runPackage, '/case'), CaseRecordError);
	}
});

test('newsroom-resolve.ts runs on Node built-ins and local files alone, through everything it imports', () => {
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
		'harness/pi/src/editorial-resolve.ts',
		'harness/pi/src/editorial.ts',
		'harness/pi/src/log.ts',
		'harness/pi/src/newsroom-command.ts',
		'harness/pi/src/newsroom-resolve.ts',
		'harness/review/case-bridge.mjs',
		'harness/review/session.mjs',
	]);
});
