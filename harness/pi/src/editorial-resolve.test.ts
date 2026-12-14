// The Case Review amendments core (editorial-resolve.ts) against the fake
// Editorial service, which applies resolve_decision_flags under fieldpress-app
// PR 8's rules: the flags listed (only those handed over, with what each
// allows), the request built from the journalist's decisions, the order of the
// calls, what happens after the newsroom applied them, and every way it can
// fail without applying anything twice. The receipt goes to a recording
// stand-in for newsroom-package.py (its own checks are in
// tests/newsroom-package-check.py); the command around this is
// newsroom-resolve.test.ts's.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { DecisionError, STALE, listFlags, parseDecisions, resolveFlags } from './editorial-resolve.ts';
import type { Decision, ListedFlag, ResolveDeps, ResolveOutcome } from './editorial-resolve.ts';
import { EditorialClient, EditorialError, stopsTheNewsroomCase } from './editorial.ts';
import type { ReviewOpening, RunPackage } from './editorial.ts';
import { fakeBatchAssessment, fakeClaim, ref, startFakeEditorial } from './test-support/fake-editorial.ts';
import type { FakeCheck, FakeDisposition, FakeEditorial, ToolAnswer } from './test-support/fake-editorial.ts';

const CASE = '00000000-0000-4000-8000-00000000c0de';
const BATCH = '00000000-0000-4000-8000-0000000ba7c4';
const id = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const claim = (n: number) => id('cccccccc', n);
const assessment = (n: number) => id('aaaaaaaa', n);
const flag = (n: number) => id('ffffffff', n);

// The batch: claims C1..C5, submitted; C9 only referenced (admitted earlier).
// C1 has one assessment; C2 none; C3 two; C4, C5 and C9 one each. C5's
// verified assessment rests on a passage linked to C5.
const [C1, C2, C3, C4, C5, C9] = [1, 2, 3, 4, 5, 9].map((n) => ref('claim', claim(n)));
const A1 = ref('assessment', assessment(1));
const A4 = ref('assessment', assessment(4));
const A5 = ref('assessment', assessment(5));
const A9 = ref('assessment', assessment(9));
const P5 = ref('source_expression', id('5e5e5e5e', 5));
const L5 = ref('claim_source_expression', id('11111111', 5));
// What a new assessment of C2 may rest on: L2 links C2 to Doe's passage P2,
// captured in E2; Doe's position S2 cites P2 and P2B. S2V2 is a position on
// another version of C2, so no basis for it.
const E2 = ref('evidence', id('e2e2e2e2', 2));
const P2 = ref('source_expression', id('5e5e5e5e', 2));
const P2B = ref('source_expression', id('5e5e5e5e', 22));
const L2 = ref('claim_source_expression', id('11111111', 2));
const S2 = ref('source_position', id('50505050', 2));
const S2V2 = ref('source_position', id('50505050', 20));
const PROVENANCE = { method: 'agent_candidate', model: 'fake-model' };
// The IDs the fake's create_ids issues, in order.
const issued = (n: number) => id('00000000', n);
const RECORDS = {
	claims: [fakeClaim(claim(1), 1, 'Acme paid Doe.'), fakeClaim(claim(2), 1, 'Doe denied it.'), fakeClaim(claim(3), 1, 'Roe chaired the board.'), fakeClaim(claim(4), 1, 'The deal closed in May.'), fakeClaim(claim(5), 1, 'Acme filed late.')],
	assessments: [
		fakeBatchAssessment(assessment(1), 1, C1),
		fakeBatchAssessment(assessment(31), 1, C3),
		fakeBatchAssessment(assessment(32), 1, C3),
		fakeBatchAssessment(assessment(4), 1, C4),
		fakeBatchAssessment(assessment(5), 1, C5, { verdict: 'verified', confidence: 'high', verification_methods: ['second_source'], basis_refs: [L5] }),
		fakeBatchAssessment(assessment(9), 1, C9),
	],
	evidence: [{ id: E2.id.uuid, version: 1, provenance: PROVENANCE, capture: { source_url: 'https://example.org/doe-interview' }, content_ref: 'sha256:d0e' }],
	source_expressions: [
		{ id: P5.id.uuid, version: 1, provenance: PROVENANCE, text: 'Acme filed on 3 June.', language: 'en' },
		{ id: P2.id.uuid, version: 1, provenance: PROVENANCE, text: 'I never took a cent from Acme.', language: 'en', speaker: 'Jane Doe', origin_ref: E2 },
		{ id: P2B.id.uuid, version: 1, provenance: PROVENANCE, text: 'Doe spoke on 3 June.', language: 'en' },
	],
	claim_source_expressions: [
		{ id: L5.id.uuid, version: 1, provenance: PROVENANCE, claim_ref: C5, source_expression_ref: P5, role: 'supports' },
		{ id: L2.id.uuid, version: 1, provenance: PROVENANCE, claim_ref: C2, source_expression_ref: P2, role: 'contradicts' },
	],
	source_positions: [
		{ id: S2.id.uuid, version: 1, provenance: PROVENANCE, claim_ref: C2, actor: { label: 'Jane Doe' }, stance: 'disputes', source_expression_refs: [P2, P2B] },
		{ id: S2V2.id.uuid, version: 1, provenance: PROVENANCE, claim_ref: ref('claim', claim(2), 2), actor: { label: 'Acme' }, stance: 'asserts', source_expression_refs: [P2B] },
	],
};
// The flags, by the claim they are on:
//   F1, F2 on C1 (amend, investigate further); F3 on C2; F4 on C1 and C2;
//   F5 on C3; F6 on C9; F7 and F8 on C4 (saved by the journalist, and not
//   saved); F9 on C5.
const [F1, F2, F3, F4, F5, F6, F7, F8, F9] = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(flag);
const check = (n: number, inputs: ReturnType<typeof ref>[], flags: string[]): FakeCheck => ({
	id: id('eeeeeeee', n),
	input_refs: inputs,
	flags: flags.map((flagId) => ({ id: flagId, code: `code_${flagId.slice(-1)}`, reason: `Reason for ${flagId.slice(-1)}.` })),
});
const CHECKS: FakeCheck[] = [
	check(1, [C1], [F1, F2]),
	check(2, [C2], [F3]),
	check(3, [C1, C2], [F4]),
	check(4, [C3], [F5]),
	check(5, [C9], [F6]),
	check(6, [C4], [F7, F8]),
	check(7, [C5], [F9]),
];
const SAVED: Record<string, FakeDisposition> = {
	[F1]: { action: 'amend', reason: 'Lower the confidence' },
	[F2]: { action: 'investigate_further' },
	[F3]: { action: 'investigate_further' },
	[F4]: { action: 'amend' },
	[F5]: { action: 'investigate_further' },
	[F6]: { action: 'investigate_further' },
	[F7]: { action: 'accept_with_reason', reason: 'The filing says so' },
	[F9]: { action: 'investigate_further', reason: 'Check the date' },
};
const ALL: ListedFlag['actions'] = ['exclude', 'accept_with_reason', 'accept_with_amendments'];

type Handler = (args: Record<string, unknown>, index: number, newsroom: FakeEditorial) => ToolAnswer;

type Setup = {
	newsroom: FakeEditorial;
	deps: ResolveDeps;
	// Each receipt the stand-in package script was asked to write.
	receipts: Array<{ args: string[]; input: Record<string, unknown> }>;
	opened: string[];
	send(decisions: Decision[], expected?: number, model?: string): Promise<ResolveOutcome>;
	// As the command sends them: stdin's JSON through parseDecisions.
	submit(input: { decisions: unknown[]; model?: string }, expected?: number): Promise<ResolveOutcome>;
	// The Case Review tools called, in order.
	tools(): string[];
	sent(): Array<Record<string, unknown>>;
};

async function setup(
	t: TestContext,
	options: { handlers?: Record<string, Handler>; checks?: FakeCheck[]; opening?: ReviewOpening | 'throws'; receipt?: 'refused' | 'throws'; unlisted?: string[] } = {},
): Promise<Setup> {
	let held: FakeEditorial | undefined;
	const handlers = Object.fromEntries(Object.entries(options.handlers ?? {}).map(([tool, handler]) => [tool, (args: Record<string, unknown>, index: number) => handler(args, index, held!)]));
	const newsroom = await startFakeEditorial({ cases: [CASE], reviewOnOrigin: true, handlers, unlisted: options.unlisted });
	held = newsroom;
	t.after(() => newsroom.close());
	newsroom.caseReview(BATCH, { caseId: CASE, records: RECORDS, checks: options.checks ?? CHECKS });
	newsroom.saveReview(BATCH, SAVED);
	const receipts: Setup['receipts'] = [];
	const opened: string[] = [];
	const runPackage: RunPackage = async (args, input) => {
		receipts.push({ args, input: input as Record<string, unknown> });
		if (options.receipt === 'throws') throw new Error('spawn ENOENT');
		if (options.receipt === 'refused') return { code: 2, stdout: '', stderr: 'newsroom-package: refused: receipts in the case is not a folder\n' };
		return { code: 0, stdout: JSON.stringify({ ok: true, already_recorded: false, receipt: `receipts/resolution-${args.at(-1)}.json` }), stderr: '' };
	};
	const deps: ResolveDeps = {
		client: new EditorialClient({ url: newsroom.url, token: newsroom.token, origins: [new URL(newsroom.url).origin] }),
		batchId: BATCH,
		caseDir: '/cases/case-a',
		runPackage,
		openReview: async (address) => {
			opened.push(address);
			if (options.opening === 'throws') throw new Error('no browser');
			return options.opening ?? 'opened';
		},
	};
	const caseReviewTools = ['get_knowledge_batch_review', 'get_knowledge_batch_info', 'resolve_decision_flags'];
	return {
		newsroom,
		deps,
		receipts,
		opened,
		send: (decisions, expected = 1, model) => resolveFlags(deps, expected, decisions, model),
		submit: async (input, expected = 1) => {
			const parsed = parseDecisions(JSON.stringify(input));
			return resolveFlags(deps, expected, parsed.decisions, parsed.model);
		},
		tools: () => newsroom.calls.map((call) => call.tool).filter((tool) => caseReviewTools.includes(tool)),
		sent: () => newsroom.callsOf('resolve_decision_flags').map((args) => args.request as Record<string, unknown>),
	};
}

const review = (newsroom: FakeEditorial) => newsroom.caseReviews.get(BATCH)!.review!;
// The journalist saves the review again: the dispositions as they are, with `changes`.
const resave = (newsroom: FakeEditorial, changes: Record<string, FakeDisposition> = {}) =>
	newsroom.saveReview(BATCH, { ...review(newsroom).disposition_by_flag_id, ...changes });
const resolved = (outcome: ResolveOutcome) => {
	assert.equal(outcome.state, 'resolved', JSON.stringify(outcome));
	return outcome as Extract<ResolveOutcome, { state: 'resolved' }>;
};
const amend = (flagId: string, reason: string, fields?: Decision['assessment']): Decision => ({ flag_id: flagId, action: 'accept_with_amendments', reason, ...(fields ? { assessment: fields } : {}) });
// A decision that adds an assessment, as stdin gives it.
const add = (flagId: string, reason: string, fields?: Record<string, unknown>, key?: string) =>
	({ flag_id: flagId, action: 'accept_with_amendments', reason, ...(fields ? { add_assessment: fields } : {}), ...(key ? { add_key: key } : {}) });
const UNVERIFIED = { verdict: 'unverified', confidence: 'low', rationale: 'Only Acme\'s filing says so.' };
const MODEL = 'test-model-1';

// ── --list ───────────────────────────────────────────────────────────────────

test('--list gives only the flags handed over and not resolved, each with the reviewer\'s note, its claim, its assessments with earlier amendments in place, and the actions its disposition allows', async (t) => {
	const at = await setup(t);
	// An earlier call amended C1's assessment, and the agent resolved F7's twin.
	review(at.newsroom).amended_assessments = [fakeBatchAssessment(assessment(1), 1, C1, { confidence: 'low', rationale: 'Only Acme\'s filing.' })];
	review(at.newsroom).disposition_by_flag_id[F8] = { action: 'accept_with_reason', reason: 'Dates match', excluded_refs: [], is_resolved_by_agent: true };

	const listed = await listFlags(at.deps, true);
	assert.equal(listed.state, 'listed');
	assert.equal(listed.review_revision, 1);
	assert.equal(listed.batch_status, 'submitted');
	assert.equal(listed.web_research, true);
	const byId = new Map(listed.flags.map((each) => [each.flag_id, each]));
	// F7 (the journalist's own accept) and F8 (the agent's) are not handed over.
	assert.deepEqual([...byId.keys()].sort(), [F1, F2, F3, F4, F5, F6, F9].sort());
	assert.deepEqual(listed.resolved_by_agent, [{ flag_id: F8, action: 'accept_with_reason', reason: 'Dates match' }]);

	const f1 = byId.get(F1)!;
	assert.deepEqual(f1, {
		flag_id: F1,
		disposition: 'amend',
		journalist_note: 'Lower the confidence',
		actions: ['accept_with_amendments'],
		revisable: true,
		addable: true,
		code: 'code_1',
		reason: 'Reason for 1.',
		excerpts: [{ record: 'claim', field: 'proposition', text: 'Acme paid Doe' }],
		claim: 'Acme paid Doe.',
		assessments: [{ assessment_id: assessment(1), verdict: 'unverified', confidence: 'low', rationale: 'Only Acme\'s filing.', verification_methods: [], amended_in_review: true, added_in_review: false }],
		basis_candidates: [],
	});
	assert.deepEqual([byId.get(F2)!.disposition, byId.get(F2)!.actions, byId.get(F2)!.journalist_note], ['investigate_further', ALL, undefined]);
	assert.deepEqual(byId.get(F9)!.assessments, [{ assessment_id: assessment(5), verdict: 'verified', confidence: 'high', rationale: 'One source so far.', verification_methods: ['second_source'], amended_in_review: false, added_in_review: false }]);
	assert.deepEqual(byId.get(F9)!.basis_candidates.map((each) => [each.basis_id, each.type]), [[L5.id.uuid, 'claim_source_expression'], [P5.id.uuid, 'source_expression']]);
	assert.equal(byId.get(F9)!.journalist_note, 'Check the date');
	// The readiness names every flag still unresolved, F8 now among the resolved.
	assert.deepEqual(listed.readiness?.unresolved_flag_ids.sort(), [F1, F2, F3, F4, F5, F6, F9].sort());
	assert.equal(listed.readiness?.decision_checks_complete, true);
	assert.doesNotMatch(listed.note, /still running/);
});

test('--list marks a flag not revisable when its claim has no assessment (it can add one) or it concerns several claims; several assessments each carry their ID; exclude only for a claim this batch submitted; no actions leaves it to the journalist', async (t) => {
	const at = await setup(t);
	const byId = new Map((await listFlags(at.deps, true)).flags.map((each) => [each.flag_id, each]));

	const noAssessment = byId.get(F3)!;
	assert.deepEqual([noAssessment.revisable, noAssessment.addable, noAssessment.actions, noAssessment.assessments], [false, true, ALL, []]);
	assert.match(noAssessment.revise_unavailable_reason!, /^the claim has no assessment in this batch to revise; accept_with_amendments can add one/);

	const several = byId.get(F5)!;
	assert.deepEqual([several.revisable, several.addable, several.actions, several.revise_unavailable_reason], [true, true, ALL, undefined]);
	assert.deepEqual(several.assessments.map((each) => each.assessment_id), [assessment(31), assessment(32)]);

	// Amend on several claims: nothing Spotlight can send.
	const twoClaims = byId.get(F4)!;
	assert.deepEqual([twoClaims.revisable, twoClaims.addable, twoClaims.actions, twoClaims.claim], [false, false, [], undefined]);
	assert.match(twoClaims.revise_unavailable_reason!, /several claims/);
	assert.match(twoClaims.note!, /the journalist decides it on the review page/);

	// C9 was not submitted in this batch: no exclude, but its assessment here can be revised.
	const elsewhere = byId.get(F6)!;
	assert.deepEqual([elsewhere.revisable, elsewhere.actions], [true, ['accept_with_reason', 'accept_with_amendments']]);
	assert.equal(elsewhere.claim, undefined);
	for (const each of byId.values()) if (each.actions.length > 0) assert.equal(each.note, undefined);
});

test('--list skips a check still running and says more flags may come; a decided batch hands nothing over', async (t) => {
	const running: FakeCheck = { id: id('eeeeeeee', 99), input_refs: [C5] };
	const at = await setup(t, { checks: [...CHECKS, running] });
	const listed = await listFlags(at.deps, false);
	assert.equal(listed.flags.length, 7);
	assert.equal(listed.web_research, false);
	assert.equal(listed.readiness?.decision_checks_complete, false);
	assert.match(listed.note, /decision checks are still running, so more flags may come/);

	at.newsroom.decideBatch(BATCH, 'admitted');
	const decided = await listFlags(at.deps, true);
	assert.deepEqual([decided.batch_status, decided.flags, decided.readiness], ['admitted', [], undefined]);
	assert.match(decided.note, /^the batch is admitted, so its review is closed/);
});

test('--list tells the member in a notice when the newsroom says this account cannot change the review, and still lists the flags; no notice otherwise or once the batch is decided', async (t) => {
	const at = await setup(t, {
		handlers: { get_knowledge_batch_review: (args, _index, newsroom) => ({ ...(newsroom.serve('get_knowledge_batch_review', args) as Record<string, unknown>), can_review: false }) },
	});
	const listed = await listFlags(at.deps, true);
	assert.match(listed.notice!, /^The newsroom says this account cannot change this batch's review, so it will refuse any decision sent from here\. Tell the member before going through the flags/);
	assert.equal(listed.flags.length, 7);
	at.newsroom.decideBatch(BATCH, 'admitted');
	assert.equal((await listFlags(at.deps, true)).notice, undefined);

	const allowed = await setup(t);
	assert.equal((await listFlags(allowed.deps, true)).notice, undefined);
	const odd = await setup(t, {
		handlers: { get_knowledge_batch_review: (args, _index, newsroom) => ({ ...(newsroom.serve('get_knowledge_batch_review', args) as Record<string, unknown>), can_review: 'no' }) },
	});
	await assert.rejects(listFlags(odd.deps, true), (error: Error) => error instanceof EditorialError && /outside the contract/.test(error.message));
});

test('--list gives what a new assessment may rest on: the claim\'s links and positions, the passages they cite and their evidence, each once and labelled; not a position on another version of the claim, nor what the review excludes', async (t) => {
	const at = await setup(t);
	const candidates = async () => (await listFlags(at.deps, true)).flags.find((each) => each.flag_id === F3)!.basis_candidates;
	assert.deepEqual(await candidates(), [
		{ basis_id: L2.id.uuid, type: 'claim_source_expression', label: 'link (contradicts) to "I never took a cent from Acme."' },
		{ basis_id: S2.id.uuid, type: 'source_position', label: 'position: Jane Doe disputes it' },
		{ basis_id: P2.id.uuid, type: 'source_expression', label: 'passage "I never took a cent from Acme.", Jane Doe' },
		{ basis_id: P2B.id.uuid, type: 'source_expression', label: 'passage "Doe spoke on 3 June."' },
		{ basis_id: E2.id.uuid, type: 'evidence', label: 'evidence: https://example.org/doe-interview' },
	]);
	// The review excludes Doe's position: it goes, and so does P2B, which only it cites.
	review(at.newsroom).excluded_refs = [{ ref: S2, cause: { kind: 'flag', flag_ids: [F2] } }];
	assert.deepEqual((await candidates()).map((each) => each.basis_id), [L2.id.uuid, P2.id.uuid, E2.id.uuid]);
});

// ── --send: the request ──────────────────────────────────────────────────────

test('Amend allows only accept_with_amendments; every refusal of a decision is a DecisionError with every reason, and nothing is sent or read for the page', async (t) => {
	const at = await setup(t);
	// A flag the agent resolved earlier.
	review(at.newsroom).disposition_by_flag_id[F8] = { action: 'accept_with_reason', reason: 'x', excluded_refs: [], is_resolved_by_agent: true };
	const cases: Array<[Decision[], RegExp]> = [
		[[{ flag_id: F1, action: 'accept_with_reason', reason: 'Fine' }], new RegExp(`flag ${F1}: accept_with_reason is not allowed here; it allows accept_with_amendments`)],
		[[{ flag_id: F1, action: 'exclude', reason: 'Drop it' }], /exclude is not allowed here; it allows accept_with_amendments/],
		[[{ flag_id: F4, action: 'accept_with_reason', reason: 'Fine' }], new RegExp(`flag ${F4}: Spotlight cannot resolve it \\(the flag concerns several claims.*leave it to the journalist`)],
		[[amend(F3, 'Lower', { confidence: 'low' })], new RegExp(`flag ${F3}: the claim has no assessment in this batch to revise; add one with add_assessment`)],
		[[amend(F5, 'Lower', { confidence: 'low' })], new RegExp(`flag ${F5}: the claim has 2 assessments in this batch; give the assessment_id of the one to revise`)],
		[[{ flag_id: F6, action: 'exclude', reason: 'Drop it' }], /exclude is not allowed here; it allows accept_with_reason, accept_with_amendments$/],
		[[{ flag_id: F7, action: 'accept_with_reason', reason: 'Fine' }], new RegExp(`flag ${F7}: not handed over: the journalist decided it \\(accept_with_reason\\) on the review page`)],
		[[{ flag_id: F8, action: 'accept_with_reason', reason: 'Fine' }], new RegExp(`flag ${F8}: already resolved by the agent`)],
		[[{ flag_id: flag(77), action: 'accept_with_reason', reason: 'Fine' }], /not a flag of this batch; use a flag ID from --list/],
	];
	for (const [decisions, reason] of cases) {
		await assert.rejects(at.send(decisions), (error: Error) => error instanceof DecisionError && reason.test(error.message), reason.source);
	}
	// Several at once: every reason, in one refusal.
	await assert.rejects(at.send([{ flag_id: F1, action: 'exclude', reason: 'x' }, { flag_id: F7, action: 'exclude', reason: 'x' }]), (error: Error) =>
		error instanceof DecisionError && error.message.includes(`flag ${F1}:`) && error.message.includes(`flag ${F7}:`));
	assert.deepEqual(at.tools().filter((tool) => tool !== 'get_knowledge_batch_review'), [], 'no address read, nothing sent');
	assert.deepEqual([at.receipts, at.opened], [[], []]);
});

test('a flag not handed over is refused with the true reason: its claim excluded by the review, not marked, or no longer listed; on a decided batch --send refuses once and sends nothing', async (t) => {
	const at = await setup(t);
	// The journalist excludes C1 through F2: F1 (amend, on C1) is inactive.
	resave(at.newsroom, { [F2]: { action: 'exclude', reason: 'Drop it', excluded_refs: [C1] } });
	const cases: Array<[Decision[], RegExp]> = [
		[[amend(F1, 'Lower', { confidence: 'low' })], new RegExp(`^flag ${F1}: not handed over: the review excludes the flag's claim, so its choice is inactive until the journalist keeps the claim$`)],
		[[{ flag_id: F8, action: 'accept_with_reason', reason: 'Fine' }], new RegExp(`^flag ${F8}: not handed over: the journalist has not marked it Amend or Investigate further$`)],
	];
	for (const [decisions, reason] of cases) {
		await assert.rejects(at.send(decisions, 2), (error: Error) => error instanceof DecisionError && reason.test(error.message), reason.source);
	}
	const unlisted = await setup(t, {
		handlers: {
			get_knowledge_batch_review: (args, _index, newsroom) => {
				const answer = newsroom.serve('get_knowledge_batch_review', args) as Record<string, unknown>;
				return { ...answer, approval_readiness: { ...(answer.approval_readiness as Record<string, unknown>), unresolved_flag_ids: [] } };
			},
		},
	});
	await assert.rejects(unlisted.send([{ flag_id: F2, action: 'accept_with_reason', reason: 'Fine' }]), (error: Error) =>
		error instanceof DecisionError && error.message === `flag ${F2}: not handed over: the newsroom no longer lists it as unresolved; list the flags again`);

	const decided = await setup(t);
	decided.newsroom.decideBatch(BATCH, 'rejected');
	await assert.rejects(decided.submit({ model: MODEL, decisions: [amend(F1, 'Lower', { confidence: 'low' }), add(F3, 'r', UNVERIFIED)] }), (error: Error) =>
		error instanceof DecisionError && error.message === 'the batch is rejected, so its review is closed and there is nothing to resolve.');
	assert.deepEqual([decided.tools(), decided.newsroom.callsOf('create_ids'), decided.receipts], [['get_knowledge_batch_review'], [], []]);
});

test('Investigate further allows all three actions, sent together in one request the newsroom applies, marked as the agent\'s', async (t) => {
	const at = await setup(t);
	const outcome = resolved(
		await at.send([
			{ flag_id: F2, action: 'accept_with_reason', reason: 'The filing supports it' },
			{ flag_id: F3, action: 'exclude', reason: 'Not ours to keep' },
			amend(F9, 'Lowered after the call', { confidence: 'medium' }),
		]),
	);
	assert.deepEqual(at.sent(), [
		{
			batch_id: BATCH,
			expected_revision: 1,
			resolution_by_flag_id: {
				[F2]: { action: 'accept_with_reason', reason: 'The filing supports it' },
				[F3]: { action: 'exclude', reason: 'Not ours to keep' },
				[F9]: { action: 'accept_with_amendments', reason: 'Lowered after the call', amended_assessment_refs: [A5] },
			},
			assessment_changes: [{ operation: 'update', assessment_ref: A5, confidence: 'medium' }],
		},
	]);
	assert.deepEqual([outcome.review_revision, outcome.assessments_revised], [2, 1]);
	assert.deepEqual(outcome.resolved, [
		{ flag_id: F2, action: 'accept_with_reason' },
		{ flag_id: F3, action: 'exclude' },
		{ flag_id: F9, action: 'accept_with_amendments' },
	]);
	const saved = review(at.newsroom);
	assert.deepEqual(saved.disposition_by_flag_id[F3], { action: 'exclude', reason: 'Not ours to keep', excluded_refs: [C2], is_resolved_by_agent: true });
	assert.equal(saved.disposition_by_flag_id[F2].is_resolved_by_agent, true);
	assert.equal(saved.amended_assessments.find((each) => each.id === assessment(5))?.confidence, 'medium');
	// What is left: F1 F4 F5 F6 handed over, F8 never saved.
	assert.deepEqual(outcome.readiness?.unresolved_flag_ids.sort(), [F1, F4, F5, F6, F8].sort());
});

test('two flags on one assessment are one update; a field equal to the assessment\'s content is not sent', async (t) => {
	const at = await setup(t);
	resolved(
		await at.send([
			// unverified and medium already: only the rationale changes from F1, only the methods from F2.
			amend(F1, 'Lowered', { verdict: 'unverified', rationale: 'Only Acme\'s filing.' }),
			amend(F2, 'Called the registry', { confidence: 'medium', verification_methods: ['re_fetched'] }),
		]),
	);
	const [request] = at.sent();
	assert.deepEqual(request.assessment_changes, [{ operation: 'update', assessment_ref: A1, rationale: 'Only Acme\'s filing.', verification_methods: ['re_fetched'] }]);
	assert.deepEqual(request.resolution_by_flag_id, {
		[F1]: { action: 'accept_with_amendments', reason: 'Lowered', amended_assessment_refs: [A1] },
		[F2]: { action: 'accept_with_amendments', reason: 'Called the registry', amended_assessment_refs: [A1] },
	});
	const amended = review(at.newsroom).amended_assessments;
	assert.equal(amended.length, 1);
	assert.deepEqual([amended[0].confidence, amended[0].rationale, amended[0].verification_methods], ['medium', 'Only Acme\'s filing.', ['re_fetched']]);
});

test('two different values for one field of one assessment are refused in either order, even when one is the current value', async (t) => {
	const at = await setup(t);
	const low = amend(F1, 'Lower', { confidence: 'low' });
	const high = amend(F2, 'Raise', { confidence: 'high' });
	// medium is A1's confidence now.
	const current = amend(F2, 'Keep', { confidence: 'medium', rationale: 'Two sources.' });
	for (const [first, second] of [[low, high], [high, low], [low, current], [current, low]]) {
		await assert.rejects(at.send([first, second]), (error: Error) =>
			error instanceof DecisionError &&
			error.message === `flag ${second.flag_id}: sets the assessment's confidence differently from flag ${first.flag_id}, on the same assessment; agree one value with the journalist`);
	}
	// The same value twice is one change.
	resolved(await at.send([low, amend(F2, 'Agree', { confidence: 'low' })]));
	assert.deepEqual(at.sent()[0].assessment_changes, [{ operation: 'update', assessment_ref: A1, confidence: 'low' }]);
});

test('an amendment that changes nothing is refused unless the assessment was amended earlier, when it goes with refs only', async (t) => {
	const at = await setup(t);
	for (const decisions of [[amend(F1, 'As is')], [amend(F1, 'As is', { confidence: 'medium', verdict: 'unverified' })]]) {
		await assert.rejects(at.send(decisions), (error: Error) =>
			error instanceof DecisionError && error.message === `flag ${F1}: accept_with_amendments changes nothing in the assessment, which was not amended earlier; give the fields that change, or choose another action`);
	}
	assert.deepEqual(at.sent(), []);

	resolved(await at.send([amend(F1, 'Lowered', { confidence: 'low' })]));
	// The journalist hands F1 back with a new note; the amendment stands.
	resave(at.newsroom, { [F1]: { action: 'amend', reason: 'Say why it is low' } });
	const listed = await listFlags(at.deps, true);
	assert.deepEqual(listed.flags.find((each) => each.flag_id === F1)?.assessments[0].amended_in_review, true);
	const outcome = resolved(await at.send([amend(F1, 'Low because only Acme\'s filing says so', { confidence: 'low' })], listed.review_revision));
	assert.equal(outcome.assessments_revised, 0);
	assert.deepEqual(at.sent()[1], {
		batch_id: BATCH,
		expected_revision: 3,
		resolution_by_flag_id: { [F1]: { action: 'accept_with_amendments', reason: 'Low because only Acme\'s filing says so', amended_assessment_refs: [A1] } },
		assessment_changes: [],
	});
	assert.equal(review(at.newsroom).disposition_by_flag_id[F1].is_resolved_by_agent, true);
});

test('the decisions\' shape is checked before anything: JSON, the one key, a flag ID, one decision a flag, a reason, an assessment only with amendments and in the newsroom\'s values', () => {
	const ok = { flag_id: F1, action: 'accept_with_amendments', reason: '  Lowered  ', assessment: { confidence: 'low', verification_methods: ['second_source', 're_fetched'] } };
	assert.deepEqual(parseDecisions(JSON.stringify({ decisions: [ok, { flag_id: F2.toUpperCase(), action: 'exclude', reason: 'Gone' }] })), {
		decisions: [
			{ flag_id: F1, action: 'accept_with_amendments', reason: 'Lowered', assessment: { confidence: 'low', verification_methods: ['second_source', 're_fetched'] } },
			{ flag_id: F2, action: 'exclude', reason: 'Gone' },
		],
	});
	const refused: Array<[unknown, RegExp]> = [
		['{"decisions": [', /not JSON/],
		[[ok], /must be \{"decisions": \[\.\.\.\]\}/],
		[{ decisions: [ok], revision: 1 }, /must be \{"decisions"/],
		[{ decisions: [] }, /no decisions to send/],
		[{ decisions: Array.from({ length: 501 }, (_, n) => ({ ...ok, flag_id: flag(n + 100) })) }, /at most 500 decisions/],
		[{ decisions: [{ ...ok, flag_id: 'F1' }] }, /flag_id must be a flag ID from --list/],
		[{ decisions: [ok, { ...ok, flag_id: F1.toUpperCase() }] }, /decided more than once/],
		[{ decisions: [{ ...ok, reason: '   ' }] }, /every decision needs a reason/],
		[{ decisions: [{ ...ok, action: 'approve' }] }, /action must be exclude, accept_with_reason or accept_with_amendments/],
		[{ decisions: [{ ...ok, action: 'accept_with_reason' }] }, /only accept_with_amendments revises or adds an assessment/],
		[{ decisions: [{ ...ok, assessment: { confidence: 'certain' } }] }, /assessment\.confidence must be one of high, medium, low/],
		[{ decisions: [{ ...ok, assessment: { verdict: 'partially_verified' } }] }, /assessment\.verdict must be one of/],
		[{ decisions: [{ ...ok, assessment: { verification_methods: ['re_fetched', 're_fetched'] } }] }, /verification_methods must be distinct values/],
		[{ decisions: [{ ...ok, assessment: { rationale: ' ' } }] }, /rationale must be text/],
		[{ decisions: [{ ...ok, assessment: { evidence_refs: [] } }] }, /assessment\.evidence_refs: not a field Spotlight revises/],
		[{ decisions: [{ ...ok, assessment_ref: A1 }] }, /unknown assessment_ref/],
	];
	for (const [input, reason] of refused) {
		assert.throws(() => parseDecisions(typeof input === 'string' ? input : JSON.stringify(input)), (error: Error) => error instanceof DecisionError && reason.test(error.message), reason.source);
	}
});

// ── --send: adding an assessment ─────────────────────────────────────────────

test('an add is a new assessment of the flag\'s claim at version 1: its ID from create_ids, the model as its agent_candidate provenance, basis_refs resolved from basis_ids; the flag names it and the newsroom holds it among the amended assessments', async (t) => {
	const at = await setup(t);
	const fields = { verdict: 'disputed', confidence: 'medium', rationale: 'Doe denies it on the record.', verification_methods: ['second_source'], basis_ids: [L2.id.uuid.toUpperCase(), E2.id.uuid] };
	const outcome = resolved(await at.submit({ model: MODEL, decisions: [add(F3, 'Doe denies it', fields)] }));
	const added = {
		id: issued(1),
		version: 1,
		provenance: { method: 'agent_candidate', model: MODEL },
		claim_ref: C2,
		verdict: 'disputed',
		confidence: 'medium',
		rationale: 'Doe denies it on the record.',
		verification_methods: ['second_source'],
		basis_refs: [L2, E2],
	};
	assert.deepEqual(at.sent(), [
		{
			batch_id: BATCH,
			expected_revision: 1,
			resolution_by_flag_id: { [F3]: { action: 'accept_with_amendments', reason: 'Doe denies it', amended_assessment_refs: [ref('assessment', issued(1))] } },
			assessment_changes: [{ operation: 'add', assessment: added }],
		},
	]);
	// The IDs are asked for once the review is read and the decisions checked, before the address and the send.
	assert.deepEqual(at.newsroom.calls.map((call) => call.tool).filter((tool) => tool !== 'tools/list'), ['get_knowledge_batch_review', 'create_ids', 'get_knowledge_batch_info', 'resolve_decision_flags']);
	assert.deepEqual(at.newsroom.callsOf('create_ids'), [{ count: 1 }]);
	assert.deepEqual([outcome.assessments_revised, outcome.assessments_added], [0, [{ assessment_id: issued(1), flag_ids: [F3] }]]);
	assert.deepEqual(review(at.newsroom).amended_assessments, [added]);
	assert.deepEqual(review(at.newsroom).amended_assessment_refs_by_flag_id[F3], [ref('assessment', issued(1))]);
	assert.deepEqual(at.receipts[0].input.assessment_changes, at.sent()[0].assessment_changes);
});

test('flags that share an add_key share one new assessment, which each names, given once or the same each time; a key across claims, with different contents or without an add_assessment is refused', async (t) => {
	const at = await setup(t);
	const outcome = resolved(await at.submit({ model: MODEL, decisions: [{ flag_id: F2, action: 'accept_with_amendments', reason: 'One source', add_key: 'acme-filing' }, add(F1, 'Lowered', UNVERIFIED, 'acme-filing')] }));
	const [request] = at.sent();
	const named = [ref('assessment', issued(1))];
	assert.deepEqual(request.resolution_by_flag_id, {
		[F2]: { action: 'accept_with_amendments', reason: 'One source', amended_assessment_refs: named },
		[F1]: { action: 'accept_with_amendments', reason: 'Lowered', amended_assessment_refs: named },
	});
	assert.deepEqual((request.assessment_changes as Array<Record<string, unknown>>).map((change) => [change.operation, (change.assessment as Record<string, unknown>).claim_ref]), [['add', C1]]);
	assert.deepEqual(outcome.assessments_added, [{ assessment_id: issued(1), flag_ids: [F2, F1] }]);
	assert.deepEqual(at.newsroom.callsOf('create_ids'), [{ count: 1 }]);

	const other = await setup(t);
	const refused: Array<[unknown[], RegExp]> = [
		[[add(F1, 'r', UNVERIFIED, 'k'), add(F3, 'r', UNVERIFIED, 'k')], new RegExp(`^flag ${F3}: add_key k is shared with a flag on another claim; one assessment assesses one claim$`)],
		[[add(F1, 'r', UNVERIFIED, 'k'), add(F2, 'r', { ...UNVERIFIED, confidence: 'medium' }, 'k')], /^add_key k: its decisions give different add_assessment; give it once, or the same each time$/],
		[[add(F1, 'r', undefined, 'k'), add(F2, 'r', undefined, 'k')], /^add_key k: no decision with it gives add_assessment$/],
	];
	for (const [decisions, reason] of refused) {
		await assert.rejects(other.submit({ model: MODEL, decisions }), (error: Error) => error instanceof DecisionError && reason.test(error.message), reason.source);
	}
	assert.deepEqual([other.newsroom.callsOf('create_ids'), other.sent()], [[], []]);
});

test('assessment_id picks among several assessments and must be one of the claim\'s; one decision cannot both revise and add; an added assessment is revised later through its assessment_id', async (t) => {
	const at = await setup(t);
	await assert.rejects(at.submit({ decisions: [{ ...amend(F5, 'Lower', { confidence: 'low' }), assessment_id: assessment(1) }] }), (error: Error) =>
		error instanceof DecisionError && error.message === `flag ${F5}: assessment_id ${assessment(1)} is not an assessment of the flag's claim; use an assessment_id from --list`);
	assert.throws(() => parseDecisions(JSON.stringify({ model: MODEL, decisions: [{ ...amend(F5, 'Both', { confidence: 'low' }), add_assessment: UNVERIFIED }] })), (error: Error) =>
		error instanceof DecisionError && /a decision either revises an assessment \(assessment, assessment_id\) or adds one \(add_assessment, add_key\), not both/.test(error.message));
	resolved(await at.submit({ decisions: [{ ...amend(F5, 'Lower the second', { confidence: 'low' }), assessment_id: assessment(32).toUpperCase() }] }));
	assert.deepEqual(at.sent()[0].assessment_changes, [{ operation: 'update', assessment_ref: ref('assessment', assessment(32)), confidence: 'low' }]);
	assert.equal(at.newsroom.callsOf('create_ids').length, 0, 'no adds, no IDs');

	const later = await setup(t);
	resolved(await later.submit({ model: MODEL, decisions: [add(F3, 'Doe denies it', UNVERIFIED)] }));
	resave(later.newsroom, { [F3]: { action: 'amend', reason: 'Say who denies it' } });
	const listed = await listFlags(later.deps, true);
	const f3 = listed.flags.find((each) => each.flag_id === F3)!;
	assert.deepEqual([f3.revisable, f3.addable, f3.revise_unavailable_reason], [true, true, undefined]);
	assert.deepEqual(f3.assessments, [{ assessment_id: issued(1), ...UNVERIFIED, verification_methods: [], amended_in_review: true, added_in_review: true }]);
	const outcome = resolved(await later.submit({ decisions: [{ ...amend(F3, 'Named Doe', { rationale: 'Jane Doe denies it on the record.' }), assessment_id: issued(1) }] }, listed.review_revision));
	assert.deepEqual([outcome.assessments_revised, outcome.assessments_added], [1, []]);
	assert.deepEqual(later.sent()[1].assessment_changes, [{ operation: 'update', assessment_ref: ref('assessment', issued(1)), rationale: 'Jane Doe denies it on the record.' }]);
	const amended = review(later.newsroom).amended_assessments;
	assert.deepEqual(amended.map((each) => [each.id, each.version, each.rationale]), [[issued(1), 1, 'Jane Doe denies it on the record.']]);
	assert.equal(later.newsroom.callsOf('create_ids').length, 1);
});

test('refused before create_ids, with nothing sent: a basis not among the flag\'s candidates or excluded, a strong verdict without methods and basis on an add or on an update, and an add without the model', async (t) => {
	const at = await setup(t);
	review(at.newsroom).excluded_refs = [{ ref: S2, cause: { kind: 'flag', flag_ids: [F2] } }];
	const strong = { verdict: 'verified', confidence: 'high', rationale: 'Two sources.' };
	const cases: Array<[unknown[], RegExp]> = [
		[[add(F3, 'r', { ...UNVERIFIED, basis_ids: [L5.id.uuid] })], new RegExp(`^flag ${F3}: basis_ids ${L5.id.uuid} not among the flag's basis_candidates; use basis_id values from --list$`)],
		[[add(F3, 'r', { ...UNVERIFIED, basis_ids: [L2.id.uuid, S2.id.uuid] })], new RegExp(`^flag ${F3}: basis_ids ${S2.id.uuid} not among the flag's basis_candidates`)],
		[[add(F3, 'r', { ...strong, verification_methods: ['second_source'] })], new RegExp(`^flag ${F3}: a verified verdict needs verification_methods and basis_ids from basis_candidates$`)],
		[[add(F3, 'r', { ...strong, verdict: 'false', basis_ids: [L2.id.uuid] })], /a false verdict needs verification_methods and basis_ids/],
		[[amend(F1, 'r', { verdict: 'verified', verification_methods: ['second_source'] })], new RegExp(`^flag ${F1}: a verified verdict needs a basis, and this assessment has none, which a revision cannot add; add a new assessment with basis_ids instead$`)],
		[[amend(F9, 'r', { verification_methods: [] })], new RegExp(`^flag ${F9}: a verified verdict needs verification_methods$`)],
	];
	for (const [decisions, reason] of cases) {
		await assert.rejects(at.submit({ model: MODEL, decisions }), (error: Error) => error instanceof DecisionError && reason.test(error.message), reason.source);
	}
	await assert.rejects(at.submit({ decisions: [add(F3, 'r', UNVERIFIED)] }), (error: Error) => error instanceof DecisionError && /a decision adds an assessment, so the decisions need "model"/.test(error.message));
	assert.deepEqual([at.newsroom.callsOf('create_ids'), at.sent()], [[], []]);
	// The same strong add with methods and a basis goes.
	resolved(await at.submit({ model: MODEL, decisions: [add(F3, 'r', { ...strong, verification_methods: ['second_source'], basis_ids: [L2.id.uuid] })] }));
});

test('create_ids is asked once for every new assessment of the request, never on a stale revision; when it fails the case stops (EditorialError, exit 5) and nothing is sent', async (t) => {
	const at = await setup(t);
	resolved(await at.submit({ model: MODEL, decisions: [add(F3, 'r', UNVERIFIED), add(F9, 'r', UNVERIFIED), amend(F1, 'r', { confidence: 'low' })] }));
	assert.deepEqual(at.newsroom.callsOf('create_ids'), [{ count: 2 }]);
	const changes = at.sent()[0].assessment_changes as Array<Record<string, unknown>>;
	assert.deepEqual(changes.map((change) => change.operation === 'add' ? [(change.assessment as Record<string, unknown>).id, (change.assessment as Record<string, unknown>).claim_ref] : [change.operation]), [['update'], [issued(1), C2], [issued(2), C5]]);

	const stale = await setup(t);
	resave(stale.newsroom);
	assert.deepEqual(await stale.submit({ model: MODEL, decisions: [add(F3, 'r', UNVERIFIED)] }, 1), { state: 'stale', review_revision: 2, reasons: [STALE] });
	assert.deepEqual(stale.newsroom.callsOf('create_ids'), []);

	for (const failure of [{ isError: true as const, text: 'Access denied' }, { httpStatus: 503 }, { result: ['not-an-id'] }, { result: [issued(7), issued(8)] }] as ToolAnswer[]) {
		const failing = await setup(t, { handlers: { create_ids: () => failure } });
		await assert.rejects(failing.submit({ model: MODEL, decisions: [add(F3, 'r', UNVERIFIED)] }), (error: Error) =>
			error instanceof EditorialError && stopsTheNewsroomCase(error) && /create_ids|HTTP 503/.test(error.message), JSON.stringify(failure));
		assert.deepEqual([failing.tools(), failing.receipts], [['get_knowledge_batch_review'], []], JSON.stringify(failure));
	}
});

test('an add\'s shape: verdict, confidence and rationale required, methods default to none, basis_ids distinct IDs (lowercased), a short add_key, and "model" whenever a decision adds', () => {
	const fields = { ...UNVERIFIED, basis_ids: [L2.id.uuid.toUpperCase()] };
	assert.deepEqual(parseDecisions(JSON.stringify({ model: ' test-model-1 ', decisions: [add(F3, 'Add', fields, 'doe.v1'), { ...amend(F5, 'Pick', { confidence: 'low' }), assessment_id: assessment(31).toUpperCase() }] })), {
		model: MODEL,
		decisions: [
			{ flag_id: F3, action: 'accept_with_amendments', reason: 'Add', add_assessment: { ...UNVERIFIED, verification_methods: [], basis_ids: [L2.id.uuid] }, add_key: 'doe.v1' },
			{ flag_id: F5, action: 'accept_with_amendments', reason: 'Pick', assessment: { confidence: 'low' }, assessment_id: assessment(31) },
		],
	});
	// A model with no add is accepted and unused.
	assert.deepEqual(parseDecisions(JSON.stringify({ model: MODEL, decisions: [{ flag_id: F2, action: 'exclude', reason: 'Gone' }] })).model, MODEL);
	const refused: Array<[Record<string, unknown>, RegExp]> = [
		[{ decisions: [add(F3, 'r', UNVERIFIED)] }, /need "model": your model's ID/],
		[{ model: 42, decisions: [add(F3, 'r', UNVERIFIED)] }, /model must be your model's ID, as text/],
		[{ model: MODEL, decisions: [add(F3, 'r', { confidence: 'low', rationale: 'x' })] }, /add_assessment\.verdict is required/],
		[{ model: MODEL, decisions: [add(F3, 'r', { ...UNVERIFIED, basis_ids: [L2.id.uuid, L2.id.uuid.toUpperCase()] })] }, /basis_ids must be distinct basis_id values/],
		[{ model: MODEL, decisions: [add(F3, 'r', { ...UNVERIFIED, basis_ids: ['L2'] })] }, /basis_ids must be distinct basis_id values/],
		[{ model: MODEL, decisions: [add(F3, 'r', { ...UNVERIFIED, basis_refs: [L2] })] }, /add_assessment\.basis_refs: not a field of a new assessment/],
		[{ model: MODEL, decisions: [add(F3, 'r', UNVERIFIED, 'not a key!')] }, /add_key must be a short label/],
		[{ model: MODEL, decisions: [{ ...amend(F5, 'r', { confidence: 'low' }), assessment_id: 'A31' }] }, /assessment_id must be an assessment_id from --list/],
		[{ model: MODEL, decisions: [{ ...add(F3, 'r', UNVERIFIED), action: 'accept_with_reason' }] }, /only accept_with_amendments revises or adds an assessment \(add_assessment\)/],
	];
	for (const [input, reason] of refused) {
		assert.throws(() => parseDecisions(JSON.stringify(input)), (error: Error) => error instanceof DecisionError && reason.test(error.message), reason.source);
	}
});

// ── --send: order and what follows the apply ─────────────────────────────────

test('the review address is read before anything is sent, once; the outcome and the receipt hold no address and only the opener gets it', async (t) => {
	const at = await setup(t);
	const outcome = resolved(await at.send([amend(F1, 'Lowered', { confidence: 'low' })]));
	assert.deepEqual(at.tools(), ['get_knowledge_batch_review', 'get_knowledge_batch_info', 'resolve_decision_flags']);
	assert.deepEqual(at.opened, [at.newsroom.reviewUrl]);
	assert.deepEqual([outcome.receipt_recorded, outcome.receipt, outcome.review_opened, outcome.notice], [true, 'receipts/resolution-2.json', true, undefined]);
	assert.match(outcome.note, /never send them again.*fact-check\.json is unchanged/);
	assert.deepEqual(at.receipts.map((each) => each.args), [['resolution', '/cases/case-a', '--batch-id', BATCH, '--revision', '2']]);
	const receipt = at.receipts[0].input;
	assert.deepEqual(Object.keys(receipt).sort(), ['approval_readiness', 'assessment_changes', 'batch_id', 'expected_revision', 'received_at', 'resolution_by_flag_id', 'review_revision']);
	assert.deepEqual([receipt.batch_id, receipt.expected_revision, receipt.review_revision], [BATCH, 1, 2]);
	assert.deepEqual(receipt.assessment_changes, at.sent()[0].assessment_changes);
	for (const written of [JSON.stringify(receipt), JSON.stringify(outcome)]) {
		assert.ok(!written.includes('review-capability-secret') && !written.includes(new URL(at.newsroom.url).host), written);
	}
});

test('once applied the outcome is resolved, whatever follows: a receipt not recorded, a page not opened, or both, each a notice', async (t) => {
	const home = (at: Setup) => new RegExp(`Open the newsroom's home page, ${new URL(at.newsroom.url).origin}/, and open this case's review from there\\.`);
	const receiptLost = /^The decisions were applied in the newsroom, but the case could not record its receipt \((.+)\)\. Nothing needs to be sent again: the newsroom holds the decisions\./;

	const refused = await setup(t, { receipt: 'refused' });
	let outcome = resolved(await refused.send([amend(F1, 'Lowered', { confidence: 'low' })]));
	assert.deepEqual([outcome.receipt_recorded, outcome.receipt, outcome.review_opened], [false, undefined, true]);
	assert.match(outcome.notice!, receiptLost);
	assert.match(outcome.notice!, /receipts in the case is not a folder/);

	const noBrowser = await setup(t, { opening: 'failed' });
	outcome = resolved(await noBrowser.send([amend(F1, 'Lowered', { confidence: 'low' })]));
	assert.deepEqual([outcome.receipt_recorded, outcome.review_opened], [true, false]);
	assert.match(outcome.notice!, /^The decisions were applied, but the review page could not be opened in a browser from here\./);
	assert.match(outcome.notice!, home(noBrowser));

	const both = await setup(t, { receipt: 'throws', opening: 'throws' });
	outcome = resolved(await both.send([amend(F1, 'Lowered', { confidence: 'low' })]));
	assert.deepEqual([outcome.receipt_recorded, outcome.review_opened], [false, false]);
	assert.match(outcome.notice!, receiptLost);
	assert.match(outcome.notice!, / The decisions were applied, but the review page could not be opened/);
	assert.match(outcome.notice!, home(both));

	// An address off the newsroom's endpoints is not opened; none at all, likewise.
	const elsewhere = await setup(t, { opening: 'refused' });
	assert.match(resolved(await elsewhere.send([amend(F1, 'Lowered', { confidence: 'low' })])).notice!, /^The newsroom returned a review address outside the newsroom's allowed endpoints/);
	const none = await setup(t, {
		handlers: { get_knowledge_batch_info: (args, _index, newsroom) => ({ ...(newsroom.serve('get_knowledge_batch_info', args) as Record<string, unknown>), review_url: undefined }) },
	});
	outcome = resolved(await none.send([amend(F1, 'Lowered', { confidence: 'low' })]));
	assert.deepEqual([outcome.review_opened, none.opened], [false, []]);
	assert.match(outcome.notice!, /^The newsroom returned no review address for this batch/);
	// Every one was sent once and applied.
	for (const at of [refused, noBrowser, both, elsewhere, none]) assert.equal(at.sent().length, 1);
});

// ── --send: nothing applied, or not known ────────────────────────────────────

test('stale: a revision that moved since --list sends nothing; a journalist save between the read and the send is a refusal read again as stale', async (t) => {
	const at = await setup(t);
	resave(at.newsroom);
	assert.deepEqual(await at.send([amend(F1, 'Lowered', { confidence: 'low' })], 1), { state: 'stale', review_revision: 2, reasons: [STALE] });
	assert.deepEqual(at.tools(), ['get_knowledge_batch_review']);

	const raced = await setup(t, {
		handlers: {
			resolve_decision_flags: (args, _index, newsroom) => {
				newsroom.saveReview(BATCH, { ...newsroom.caseReviews.get(BATCH)!.review!.disposition_by_flag_id });
				return newsroom.serve('resolve_decision_flags', args);
			},
		},
	});
	assert.deepEqual(await raced.send([amend(F1, 'Lowered', { confidence: 'low' })]), { state: 'stale', review_revision: 2, reasons: [STALE] });
	assert.deepEqual(raced.tools(), ['get_knowledge_batch_review', 'get_knowledge_batch_info', 'resolve_decision_flags', 'get_knowledge_batch_review']);
	assert.deepEqual([raced.receipts, raced.opened], [[], []]);
	assert.equal(review(raced.newsroom).disposition_by_flag_id[F1].is_resolved_by_agent, false);
});

test('refused: the newsroom\'s text as written, with any address in it removed, and nothing recorded or opened', async (t) => {
	const admitted = await setup(t, {
		handlers: {
			resolve_decision_flags: (args, _index, newsroom) => {
				newsroom.decideBatch(BATCH, 'admitted');
				return newsroom.serve('resolve_decision_flags', args);
			},
		},
	});
	assert.deepEqual(await admitted.send([amend(F1, 'Lowered', { confidence: 'low' })]), { state: 'refused', review_revision: 1, errors: ['An admitted batch cannot be resolved'] });
	assert.deepEqual([admitted.receipts, admitted.opened], [[], []]);

	const invalid = await setup(t, {
		handlers: { resolve_decision_flags: (_args, _index, newsroom) => ({ isError: true, text: `Invalid flag resolution: flag ${F1}: see ${newsroom.reviewUrl}` }) },
	});
	const outcome = await invalid.send([amend(F1, 'Lowered', { confidence: 'low' })]);
	assert.deepEqual(outcome, { state: 'refused', review_revision: 1, errors: [`Invalid flag resolution: flag ${F1}: see [address removed]`] });
	assert.deepEqual(invalid.sent().length, 1, 'never sent again');
});

test('a refusal after the commit (the review moved to this request\'s own revision) is resolved with `recovered`, with or without an add; nothing is sent twice', async (t) => {
	const failsAfterStoring: Handler = (args, _index, newsroom) => {
		newsroom.serve('resolve_decision_flags', args);
		return { isError: true, text: 'Internal error' };
	};
	const at = await setup(t, { handlers: { resolve_decision_flags: failsAfterStoring } });
	const outcome = resolved(await at.send([amend(F1, 'Lowered', { confidence: 'low' }), { flag_id: F2, action: 'accept_with_reason', reason: 'Fine' }]));
	assert.deepEqual([outcome.recovered, outcome.review_revision, outcome.assessments_revised, outcome.receipt_recorded, outcome.review_opened], [true, 2, 1, true, true]);
	assert.deepEqual([at.receipts[0].input.recovered, at.receipts[0].input.expected_revision, at.receipts[0].input.review_revision], [true, 1, 2]);
	assert.deepEqual(at.tools(), ['get_knowledge_batch_review', 'get_knowledge_batch_info', 'resolve_decision_flags', 'get_knowledge_batch_review']);

	const adding = await setup(t, { handlers: { resolve_decision_flags: failsAfterStoring } });
	const added = resolved(await adding.submit({ model: MODEL, decisions: [add(F3, 'Doe denies it', UNVERIFIED)] }));
	assert.deepEqual([added.recovered, added.assessments_added], [true, [{ assessment_id: issued(1), flag_ids: [F3] }]]);
	assert.deepEqual([adding.sent().length, adding.newsroom.callsOf('create_ids').length], [1, 1]);
});

test('a lost answer is read again: applied is resolved with `recovered`, named after the revision read; not applied is not_applied; nothing is sent twice', async (t) => {
	const applied = await setup(t, {
		handlers: {
			resolve_decision_flags: (args, _index, newsroom) => {
				newsroom.serve('resolve_decision_flags', args);
				// And the journalist saves once more before the re-read.
				newsroom.saveReview(BATCH, { ...newsroom.caseReviews.get(BATCH)!.review!.disposition_by_flag_id });
				return { httpStatus: 502 };
			},
		},
	});
	const outcome = resolved(await applied.send([amend(F1, 'Lowered', { confidence: 'low' }), { flag_id: F2, action: 'accept_with_reason', reason: 'Fine' }]));
	assert.deepEqual([outcome.recovered, outcome.review_revision, outcome.receipt_recorded, outcome.review_opened], [true, 3, true, true]);
	assert.deepEqual(applied.receipts[0].args.slice(-2), ['--revision', '3']);
	assert.deepEqual([applied.receipts[0].input.recovered, applied.receipts[0].input.expected_revision, applied.receipts[0].input.review_revision], [true, 1, 3]);
	assert.equal(applied.sent().length, 1);

	// An answer the harness cannot read is lost as well.
	const unreadable = await setup(t, {
		handlers: { resolve_decision_flags: (args, _index, newsroom) => ({ ...(newsroom.serve('resolve_decision_flags', args) as Record<string, unknown>), review_revision: 'two' }) },
	});
	assert.equal(resolved(await unreadable.send([amend(F1, 'Lowered', { confidence: 'low' })])).recovered, true);

	const dropped = await setup(t, { handlers: { resolve_decision_flags: () => ({ httpStatus: 502 }) } });
	const lost = await dropped.send([amend(F1, 'Lowered', { confidence: 'low' })]);
	assert.equal(lost.state, 'not_applied');
	assert.match((lost as { reasons: string[] }).reasons[0], /did not show as applied\. List the flags again before deciding again\.$/);
	assert.deepEqual([dropped.receipts, dropped.opened, dropped.sent().length], [[], [], 1]);
	// A flag the journalist resolved herself meanwhile is not the agent's: still not applied.
	const herself = await setup(t, {
		handlers: {
			resolve_decision_flags: (_args, _index, newsroom) => {
				newsroom.saveReview(BATCH, { ...newsroom.caseReviews.get(BATCH)!.review!.disposition_by_flag_id, [F2]: { action: 'accept_with_reason', reason: 'Mine' } });
				return { httpStatus: 502 };
			},
		},
	});
	assert.equal((await herself.send([{ flag_id: F2, action: 'accept_with_reason', reason: 'Fine' }])).state, 'not_applied');
});

test('a lost answer with an add: recovered when the re-read shows an assessment it added, even after the journalist changed the flag, with the receipt and the outcome naming its ID; an add missing from the re-read falls back to the flags', async (t) => {
	const lostAfterApplying = (drop = false): Handler => (args, _index, newsroom) => {
		newsroom.serve('resolve_decision_flags', args);
		// The re-read shows the flags resolved, but not the new assessment.
		if (drop) review(newsroom).amended_assessments = [];
		return { httpStatus: 502 };
	};
	const applied = await setup(t, { handlers: { resolve_decision_flags: lostAfterApplying() } });
	const outcome = resolved(await applied.submit({ model: MODEL, decisions: [add(F3, 'Doe denies it', UNVERIFIED), add(F9, 'Another reading', UNVERIFIED)] }));
	assert.deepEqual([outcome.recovered, outcome.review_revision, outcome.assessments_added], [true, 2, [{ assessment_id: issued(1), flag_ids: [F3] }, { assessment_id: issued(2), flag_ids: [F9] }]]);
	const receipt = applied.receipts[0].input;
	assert.equal(receipt.recovered, true);
	assert.deepEqual((receipt.assessment_changes as Array<{ assessment: { id: string } }>).map((change) => change.assessment.id), [issued(1), issued(2)]);
	assert.deepEqual(review(applied.newsroom).amended_assessments.map((each) => each.id), [issued(1), issued(2)]);
	assert.equal(applied.sent().length, 1);

	// The added assessment dropped since: the flags still show the agent's resolution.
	const missing = await setup(t, { handlers: { resolve_decision_flags: lostAfterApplying(true) } });
	const byFlags = resolved(await missing.submit({ model: MODEL, decisions: [add(F3, 'Doe denies it', UNVERIFIED)] }));
	assert.deepEqual([byFlags.recovered, review(missing.newsroom).amended_assessments], [true, []]);
	// Neither the add nor the flag shows: not_applied.
	const neither = await setup(t, {
		handlers: {
			resolve_decision_flags: (args, index, newsroom) => {
				const answer = lostAfterApplying(true)(args, index, newsroom);
				resave(newsroom, { [F3]: { action: 'accept_with_reason', reason: 'Mine after all' } });
				return answer;
			},
		},
	});
	assert.equal((await neither.submit({ model: MODEL, decisions: [add(F3, 'Doe denies it', UNVERIFIED)] })).state, 'not_applied');
	assert.deepEqual([neither.receipts, neither.opened, neither.sent().length], [[], [], 1]);

	// The journalist changes F3 before the re-read: the new assessment still
	// proves the request applied. Without an add, the same change is not_applied.
	const changedSince = (args: Record<string, unknown>, newsroom: FakeEditorial) => {
		newsroom.serve('resolve_decision_flags', args);
		resave(newsroom, { [F3]: { action: 'accept_with_reason', reason: 'Mine after all' } });
		return { httpStatus: 502 };
	};
	const changed = await setup(t, { handlers: { resolve_decision_flags: (args, _index, newsroom) => changedSince(args, newsroom) } });
	const kept = resolved(await changed.submit({ model: MODEL, decisions: [add(F3, 'Doe denies it', UNVERIFIED)] }));
	assert.deepEqual([kept.recovered, kept.review_revision, review(changed.newsroom).disposition_by_flag_id[F3].is_resolved_by_agent], [true, 3, false]);
	const noAdd = await setup(t, { handlers: { resolve_decision_flags: (args, _index, newsroom) => changedSince(args, newsroom) } });
	assert.equal((await noAdd.send([{ flag_id: F3, action: 'accept_with_reason', reason: 'Fine' }])).state, 'not_applied');
});

test('a lost answer whose re-read fails stops the case (EditorialError, exit 5) saying the decisions may have been applied, never that nothing was', async (t) => {
	for (const failure of [{ isError: true as const, text: 'Access denied' }, { httpStatus: 503 }]) {
		const at = await setup(t, {
			handlers: {
				resolve_decision_flags: (args, _index, newsroom) => (newsroom.serve('resolve_decision_flags', args), { httpStatus: 502 }),
				get_knowledge_batch_review: (args, index, newsroom) => (index === 0 ? newsroom.serve('get_knowledge_batch_review', args) : failure),
			},
		});
		await assert.rejects(at.send([amend(F1, 'Lowered', { confidence: 'low' })]), (error: Error) =>
			error instanceof EditorialError && stopsTheNewsroomCase(error) &&
			/^the newsroom's answer was lost and the review could not be read again, so the decisions may have been applied; list the flags again before deciding again \(/.test(error.message));
		assert.deepEqual([at.receipts, at.sent().length], [[], 1]);
	}
	// A refusal may follow the commit: a failing re-read after it may hide applied decisions too.
	for (const failure of [{ isError: true as const, text: 'Access denied' }, { httpStatus: 503 }]) {
		const refused = await setup(t, {
			handlers: {
				resolve_decision_flags: () => ({ isError: true, text: 'Invalid flag resolution: no' }),
				get_knowledge_batch_review: (args, index, newsroom) => (index === 0 ? newsroom.serve('get_knowledge_batch_review', args) : failure),
			},
		});
		await assert.rejects(refused.send([amend(F1, 'Lowered', { confidence: 'low' })]), (error: Error) =>
			error instanceof EditorialError && stopsTheNewsroomCase(error) &&
			/^the newsroom refused the request, and the review could not be read again to check whether the refusal came after it was stored, so the decisions may have been applied; list the flags again before deciding again \(/.test(error.message));
		assert.deepEqual([refused.receipts, refused.sent().length], [[], 1]);
	}
});

test('a newsroom without the tools sends nothing; a review answer outside the contract stops the case (EditorialError, exit 5), never a usage error', async (t) => {
	const older = await setup(t, { unlisted: ['resolve_decision_flags'] });
	await assert.rejects(older.send([amend(F1, 'Lowered', { confidence: 'low' })]), (error: Error) =>
		error instanceof EditorialError && /does not offer Case Review amendments yet \(it lists no resolve_decision_flags tool\), so nothing was sent/.test(error.message));
	assert.deepEqual(older.tools(), []);
	assert.equal((await listFlags(older.deps, true)).flags.length, 7, '--list needs only the review');

	type Answer = Record<string, unknown>;
	const batchOf = (answer: Answer) => answer.batch as Answer;
	const malformed: Array<[string, (answer: Answer) => Answer]> = [
		['no records', (answer) => ({ ...answer, batch: { ...batchOf(answer), records: undefined } })],
		['readiness not an object', (answer) => ({ ...answer, approval_readiness: 'ready' })],
		['checks not a list', (answer) => ({ ...answer, batch: { ...batchOf(answer), decision_checks: {} } })],
		['a flag without its reason', (answer) => {
			const checks = (batchOf(answer).decision_checks as Answer[]).map((each) => ({ ...each, result: { ...(each.result as Answer), flags: [{ id: F1, code: 'x' }] } }));
			return { ...answer, batch: { ...batchOf(answer), decision_checks: checks } };
		}],
		['a review at revision 0', (answer) => ({ ...answer, batch: { ...batchOf(answer), review: { ...(batchOf(answer).review as Answer), revision: 0 } } })],
		['an assessment without its verdict', (answer) => {
			const records = batchOf(answer).records as Answer;
			return { ...answer, batch: { ...batchOf(answer), records: { ...records, assessments: [{ ...(records.assessments as Answer[])[0], verdict: undefined }] } } };
		}],
		['another batch', (answer) => ({ ...answer, batch: { ...batchOf(answer), batch_info: { ...(batchOf(answer).batch_info as Answer), id: id('00000000', 5) } } })],
	];
	for (const [what, change] of malformed) {
		const at = await setup(t, { handlers: { get_knowledge_batch_review: (args, _index, newsroom) => change(newsroom.serve('get_knowledge_batch_review', args) as Answer) } });
		await assert.rejects(listFlags(at.deps, true), (error: Error) => error instanceof EditorialError && stopsTheNewsroomCase(error), what);
		await assert.rejects(at.send([amend(F1, 'Lowered', { confidence: 'low' })]), (error: Error) => error instanceof EditorialError, what);
		assert.equal(at.sent().length, 0, what);
	}
});
