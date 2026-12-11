// The publication review core (editorial-release.ts) against the fake
// Editorial service: the selection rules with exact versions, a pending
// release reopened (same records, or others), conflict and lost-answer
// recovery with no second attempt, a new release after a rejection, the
// records a new release leaves out, and no review address anywhere but the
// opener. The receipt goes to a recording stand-in for newsroom-package.py
// (its own checks are in tests/newsroom-package-check.py).
import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { listRoots, stageRelease } from './editorial-release.ts';
import type { ReleaseDeps, Selection, StageOutcome } from './editorial-release.ts';
import { EditorialClient, EditorialError, EditorialToolError } from './editorial.ts';
import type { RunPackage } from './editorial.ts';
import { fakeAssessment, fakeClaim, fakeEvent, fakeMembership, fakeStoryArc, ref, startFakeEditorial } from './test-support/fake-editorial.ts';
import type { FakeEditorial, ToolHandler } from './test-support/fake-editorial.ts';

const CASE = '00000000-0000-4000-8000-00000000c0de';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`.replace(/^0{8}/, 'aaaaaaaa');
const C1 = id(1); // a claim admitted at v1, then v2
const C2 = id(2);
const E1 = id(11); // tied to C1 v2
const E2 = id(12); // its only membership cites C1 v1: never keepable
const E3 = id(13); // tied to C2 v1
const A1 = id(21);
const ASSESSMENT = id(31);

// One case's admitted records, as two batches admitted them.
function admitCase(newsroom: FakeEditorial): void {
	newsroom.admit(CASE, {
		claims: [fakeClaim(C1, 1, 'Acme paid Doe.'), fakeClaim(C1, 2, 'Acme paid Doe   $5,000 in 2024.'), fakeClaim(C2, 1, 'Doe chaired the board.')],
		events: [fakeEvent(E1, 1, 'paid Doe'), fakeEvent(E2, 1, 'signed the deal', ['Acme', 'Doe']), fakeEvent(E3, 1, 'met the board')],
		story_arcs: [fakeStoryArc(A1, 1, 'Acme and its board')],
		claim_event_memberships: [
			fakeMembership(id(41), 1, ref('claim', C1, 2), ref('event', E1, 1)),
			fakeMembership(id(42), 1, ref('claim', C1, 1), ref('event', E2, 1)),
			fakeMembership(id(43), 1, ref('claim', C2, 1), ref('event', E3, 1)),
		],
		assessments: [fakeAssessment(ASSESSMENT, 1, ref('claim', C1, 2))],
	});
}

type Setup = {
	newsroom: FakeEditorial;
	deps: ReleaseDeps;
	// Each receipt the stand-in package script was asked to write.
	receipts: Array<{ args: string[]; input: Record<string, unknown> }>;
	opened: string[];
	stage(selection: Selection): Promise<StageOutcome>;
	tools(): string[];
};

async function setup(t: TestContext, options: { handlers?: Record<string, ToolHandler>; opening?: 'opened' | 'failed'; admit?: boolean } = {}): Promise<Setup> {
	const newsroom = await startFakeEditorial({ cases: [CASE], reviewOnOrigin: true, handlers: options.handlers });
	t.after(() => newsroom.close());
	const origin = new URL(newsroom.url).origin;
	const receipts: Setup['receipts'] = [];
	const opened: string[] = [];
	const runPackage: RunPackage = async (args, input) => {
		receipts.push({ args, input: input as Record<string, unknown> });
		return { code: 0, stdout: JSON.stringify({ ok: true, receipt: `receipts/release-${args[3]}.json` }), stderr: '' };
	};
	const deps: ReleaseDeps = {
		client: new EditorialClient({ url: newsroom.url, token: newsroom.token, origins: [origin] }),
		caseRef: CASE,
		caseDir: '/cases/case-a',
		runPackage,
		openReview: async (address) => (opened.push(address), options.opening ?? 'opened'),
	};
	if (options.admit !== false) admitCase(newsroom);
	return { newsroom, deps, receipts, opened, stage: (selection) => stageRelease(deps, selection), tools: () => newsroom.calls.map((call) => call.tool) };
}

const selectedIds = (newsroom: FakeEditorial, releaseId: string) =>
	newsroom.releases.get(releaseId)!.refs.filter((entry) => entry.is_selected).map((entry) => `${entry.ref.id.uuid}@${entry.ref.version}`).sort();
const staged = (outcome: StageOutcome) => {
	assert.ok(outcome.state === 'staged' || outcome.state === 'already_pending', JSON.stringify(outcome));
	return outcome;
};

test('--select pins each ID to its current version; an event goes only with the claim its membership cites, exactly', async (t) => {
	const at = await setup(t);
	const outcome = staged(await at.stage({ ids: [C1, E1, A1] }));
	assert.equal(outcome.state, 'staged');
	assert.deepEqual(selectedIds(at.newsroom, outcome.release_id), [`${C1}@2`, `${E1}@1`, `${A1}@1`].sort());
	// The newsroom added the membership (the fake adds memberships only, not
	// assessments or cited versions as the newsroom does).
	assert.deepEqual(outcome.counts, { selected: 3, included: 4 });
	assert.deepEqual(outcome.warnings, []);
	assert.deepEqual(outcome.dropped_events, []);
});

test('--select refuses, before anything is staged: an unknown ID, a record that is not a root, an event without its claim (naming it), and an event whose membership cites an older claim version', async (t) => {
	const at = await setup(t);
	const unknown = id(99);
	const outcome = await at.stage({ ids: [unknown, ASSESSMENT, E3, E2, C1] });
	assert.equal(outcome.state, 'refused');
	const reasons = (outcome as { reasons: string[] }).reasons;
	assert.equal(reasons.length, 4, reasons.join('\n'));
	assert.match(reasons[0], new RegExp(`^${unknown}: not an admitted record of this case`));
	assert.match(reasons[1], new RegExp(`^${ASSESSMENT}: it is one of the case's assessments, not a claim, event or story arc`));
	assert.match(reasons[2], new RegExp(`^event ${E3}: .*add claim ${C2}`));
	assert.match(reasons[3], new RegExp(`^event ${E2}: no claim-event membership ties this version of the event to a current claim.*new batch`));
	assert.ok(!at.tools().includes('create_ids') && !at.tools().includes('start_publication_review'));
	assert.deepEqual(at.receipts, []);
	assert.deepEqual(at.opened, []);

	// With the claim added, the event goes.
	assert.equal(staged(await at.stage({ ids: [C2, E3] })).state, 'staged');
});

test('--all stages every current root the newsroom can keep and lists the event it dropped; the newsroom accepts the request as built', async (t) => {
	const at = await setup(t);
	const outcome = staged(await at.stage({ all: true }));
	assert.deepEqual(outcome.dropped_events, [{ id: E2, version: 1, reason: 'needs_membership' }]);
	assert.deepEqual(selectedIds(at.newsroom, outcome.release_id), [`${C1}@2`, `${C2}@1`, `${E1}@1`, `${E3}@1`, `${A1}@1`].sort());
	assert.deepEqual(at.tools().filter((tool) => tool === 'start_publication_review'), ['start_publication_review']);
});

test('the receipt and the outcome hold no review address, no release document and no emails; only the opener gets the address', async (t) => {
	const at = await setup(t);
	const outcome = staged(await at.stage({ all: true }));
	assert.deepEqual(at.opened, [at.newsroom.reviewUrl]);
	assert.equal(outcome.review_opened, true);
	assert.equal(outcome.receipt, `receipts/release-${outcome.release_id}.json`);
	assert.deepEqual(at.receipts.map((each) => each.args), [['release', '/cases/case-a', '--release-id', outcome.release_id]]);
	const receipt = at.receipts[0].input;
	assert.deepEqual(Object.keys(receipt).sort(), ['created_at', 'digest', 'received_at', 'refs', 'release_id', 'status', 'warnings']);
	assert.equal(receipt.status, 'pending');
	assert.equal(receipt.digest, outcome.digest);
	for (const written of [JSON.stringify(receipt), JSON.stringify(outcome)]) {
		assert.ok(!written.includes('review-capability-secret') && !written.includes(new URL(at.newsroom.url).host), written);
		assert.ok(!written.includes('@newsroom.example'), written);
	}
});

test('a pending release with the same records is reopened, never replaced: already_pending, with versions admitted since listed as superseded and the receipt written again', async (t) => {
	const at = await setup(t);
	const first = staged(await at.stage({ ids: [C1, A1] }));
	// A batch admitted since revises the claim.
	at.newsroom.admit(CASE, { claims: [fakeClaim(C1, 3, 'Acme paid Doe $6,000 in 2024.')] });
	const again = staged(await at.stage({ ids: [A1, C1] }));
	assert.equal(again.state, 'already_pending');
	assert.equal(again.release_id, first.release_id);
	assert.deepEqual(again.superseded, [{ id: C1, selected: 2, current: 3 }]);
	assert.equal(at.newsroom.releases.size, 1);
	assert.equal(at.tools().filter((tool) => tool === 'start_publication_review').length, 1);
	assert.equal(at.receipts.length, 2);
	assert.deepEqual(at.opened, [at.newsroom.reviewUrl, at.newsroom.reviewUrl]);
});

test('a pending release with other records stops the run with the differences and opens its page, even when the selection itself would be refused', async (t) => {
	const at = await setup(t);
	const pending = staged(await at.stage({ ids: [C1] }));
	const other = await at.stage({ ids: [C1, A1] });
	assert.equal(other.state, 'other_release_pending');
	assert.deepEqual(other, {
		state: 'other_release_pending',
		release_id: pending.release_id,
		only_in_pending: [],
		only_in_request: [A1],
		reasons: [
			'another release of this case is pending review, with other records than requested, so nothing was staged. Its review page was opened: an editor approves or rejects it there. Once it is decided, run this again.',
		],
		review_opened: true,
	});
	// A selection the command would refuse does not hide the pending release.
	const hidden = await at.stage({ ids: [E2] });
	assert.equal(hidden.state, 'other_release_pending');
	assert.equal(at.newsroom.releases.size, 1);
	assert.equal(at.receipts.length, 1, 'no receipt for a release that is not the requested one');
	assert.equal(at.opened.length, 3);
});

test('a conflict (a release staged meanwhile elsewhere) reads the case once more and reopens that release; nothing is staged twice', async (t) => {
	let newsroom: FakeEditorial | undefined;
	const at = await setup(t, {
		handlers: {
			start_publication_review: (args, index) => {
				// A colleague stages first, from another client.
				if (index === 0) newsroom!.serve('start_publication_review', { request: { case_id: CASE, release_id: id(500).replace(/^aaaaaaaa/, '00000000'), refs: [ref('story_arc', A1)] } });
				return newsroom!.serve('start_publication_review', args);
			},
		},
	});
	newsroom = at.newsroom;
	const outcome = await at.stage({ ids: [C1] });
	assert.equal(outcome.state, 'other_release_pending');
	assert.deepEqual([(outcome as { only_in_pending: string[] }).only_in_pending, (outcome as { only_in_request: string[] }).only_in_request], [[A1], [C1]]);
	assert.deepEqual(at.tools(), ['get_case_knowledge', 'get_case_info', 'create_ids', 'start_publication_review', 'get_case_info', 'get_release']);
	assert.equal(at.newsroom.releases.size, 1);
});

test('a lost answer after the newsroom stored the release recovers it as already_pending with its receipt; a lost answer with nothing stored stops (a service failure) without a second attempt', async (t) => {
	let newsroom: FakeEditorial | undefined;
	let store = true;
	const at = await setup(t, {
		handlers: {
			start_publication_review: (args) => {
				if (store) newsroom!.serve('start_publication_review', args);
				return { httpStatus: 502 };
			},
		},
	});
	newsroom = at.newsroom;
	const recovered = staged(await at.stage({ ids: [C1, A1] }));
	assert.equal(recovered.state, 'already_pending');
	assert.equal(at.receipts.length, 1);
	assert.deepEqual(at.opened, [at.newsroom.reviewUrl]);

	at.newsroom.decide(recovered.release_id, 'rejected');
	store = false;
	await assert.rejects(at.stage({ ids: [C1] }), (error: Error) => error instanceof EditorialError && /HTTP 502/.test(error.message));
	assert.equal(at.tools().filter((tool) => tool === 'start_publication_review').length, 2, 'one call per run');
});

test('the newsroom\'s own refusals stop the run with their reasons: invalid and access_denied; a tool error is the caller\'s (exit 3)', async (t) => {
	let category = 'invalid';
	const at = await setup(t, { handlers: { start_publication_review: () => ({ rejected: [`refs[0]: refused (${category}) at https://elsewhere.example/x`], category }) } });
	for (const each of ['invalid', 'access_denied']) {
		category = each;
		assert.deepEqual(await at.stage({ ids: [C1] }), { state: 'refused', reasons: [`refs[0]: refused (${each}) at https://elsewhere.example/x`] });
	}
	assert.deepEqual(at.receipts, []);
	assert.deepEqual(at.opened, []);
	const unknownCase = { ...at.deps, caseRef: '00000000-0000-4000-8000-0000000000ff' };
	await assert.rejects(stageRelease(unknownCase, { all: true }), EditorialToolError);
});

test('after a rejection the next run stages a new release under a new ID; after an approval, a release that leaves approved records out lists them, and a record selected at a newer version is not left out', async (t) => {
	const at = await setup(t);
	const rejected = staged(await at.stage({ ids: [C1] }));
	at.newsroom.decide(rejected.release_id, 'rejected', 'Not yet.');
	const approved = staged(await at.stage({ ids: [C1, C2, E1, A1] }));
	assert.notEqual(approved.release_id, rejected.release_id);
	assert.equal(approved.state, 'staged');
	assert.deepEqual(approved.left_out, []);
	at.newsroom.decide(approved.release_id, 'approved');

	at.newsroom.admit(CASE, { claims: [fakeClaim(C1, 3, 'Acme paid Doe $6,000 in 2024.')] });
	const narrower = staged(await at.stage({ ids: [C1, C2] }));
	assert.deepEqual(narrower.left_out, [{ id: E1, type: 'event' }, { id: A1, type: 'story_arc' }]);
	assert.match(narrower.note, /records left out of it stop being public/);
});

test('--list prints each current root with one line of text and whether the latest approved release holds it, the latest release\'s status and reason, and the snapshot rule', async (t) => {
	const at = await setup(t);
	const first = staged(await at.stage({ ids: [C1, A1] }));
	at.newsroom.decide(first.release_id, 'approved');
	const second = staged(await at.stage({ ids: [C2] }));
	at.newsroom.decide(second.release_id, 'rejected', 'Missing the payments.');
	const listed = await listRoots(at.deps);
	assert.deepEqual(listed.roots.map((root) => [root.type, root.id, root.version, root.text, root.in_last_approved]), [
		['claim', C1, 2, 'Acme paid Doe $5,000 in 2024.', true],
		['claim', C2, 1, 'Doe chaired the board.', false],
		['event', E1, 1, 'Acme: paid Doe', false],
		['event', E2, 1, 'Acme, Doe: signed the deal', false],
		['event', E3, 1, 'Acme: met the board', false],
		['story_arc', A1, 1, 'Acme and its board', true],
	]);
	assert.deepEqual(listed.latest_release, { id: second.release_id, status: 'rejected', reason: 'Missing the payments.' });
	assert.equal(listed.pending_release, undefined);
	assert.match(listed.note, /complete snapshot/);
});

test('nothing admitted: --list says so and staging is refused; a review page that cannot be opened leaves the release pending with a notice', async (t) => {
	const empty = await setup(t, { admit: false });
	const listed = await listRoots(empty.deps);
	assert.deepEqual(listed.roots, []);
	assert.match(listed.note, /nothing of this case is admitted/);
	const refused = await empty.stage({ all: true });
	assert.equal(refused.state, 'refused');
	assert.ok(!empty.tools().includes('create_ids'));

	const headless = await setup(t, { opening: 'failed' });
	const outcome = staged(await headless.stage({ ids: [C1] }));
	assert.equal(outcome.review_opened, false);
	assert.match(outcome.notice!, new RegExp(`Open the newsroom's home page, ${new URL(headless.newsroom.url).origin}/,`));
	assert.equal(headless.receipts.length, 1);
});

test('a pending release with other records whose page cannot be opened says so in its reasons and its notice', async (t) => {
	const headless = await setup(t, { opening: 'failed' });
	staged(await headless.stage({ ids: [C1] }));
	const other = await headless.stage({ ids: [C1, A1] });
	assert.equal(other.state, 'other_release_pending');
	const { reasons, review_opened, notice } = other as { reasons: string[]; review_opened: boolean; notice?: string };
	assert.equal(review_opened, false);
	assert.match(reasons[0], /Its review page was not opened \(see the notice\): an editor approves or rejects it there/);
	assert.doesNotMatch(reasons[0], /page was opened/);
	assert.match(notice!, new RegExp(`Open the newsroom's home page, ${new URL(headless.newsroom.url).origin}/,`));
	assert.equal(headless.newsroom.releases.size, 1);
});

test('the latest approved release is the one approved last: --list marks its records and a new release lists what it leaves out of it', async (t) => {
	const at = await setup(t);
	const first = staged(await at.stage({ ids: [C1, C2] }));
	at.newsroom.decide(first.release_id, 'approved');
	const second = staged(await at.stage({ ids: [A1] }));
	assert.deepEqual(second.left_out, [{ id: C1, type: 'claim' }, { id: C2, type: 'claim' }]);
	at.newsroom.decide(second.release_id, 'approved');
	const listed = await listRoots(at.deps);
	assert.deepEqual(listed.roots.filter((root) => root.in_last_approved).map((root) => root.id), [A1]);
	const third = staged(await at.stage({ ids: [C1] }));
	assert.deepEqual(third.left_out, [{ id: A1, type: 'story_arc' }]);
});

test('the newsroom\'s warnings and refusal reasons reach the outcome without a newsroom address; the receipt keeps the warnings, scrubbed too', async (t) => {
	let newsroom: FakeEditorial | undefined;
	let refuse = false;
	const at = await setup(t, {
		handlers: {
			start_publication_review: (args) => {
				const address = `${new URL(newsroom!.url).origin}/cases/x/releases/y/review?cap=review-capability-secret`;
				if (refuse) return { rejected: [`refs[0]: see ${address}`], category: 'invalid' };
				const answer = newsroom!.serve('start_publication_review', args) as Record<string, unknown>;
				return { ...answer, warnings: [{ code: 'superseded_selection', message: `claim superseded, see ${address}` }] };
			},
		},
	});
	newsroom = at.newsroom;
	const outcome = staged(await at.stage({ ids: [C1] }));
	assert.deepEqual(outcome.warnings, ['claim superseded, see [address removed]']);
	assert.ok(!JSON.stringify(at.receipts[0].input).includes('review-capability-secret'));
	assert.match(JSON.stringify(at.receipts[0].input.warnings), /claim superseded, see \[/);
	at.newsroom.decide(outcome.release_id, 'rejected');
	refuse = true;
	assert.deepEqual(await at.stage({ ids: [C1] }), { state: 'refused', reasons: ['refs[0]: see [address removed]'] });
});

test('a conflict whose re-read finds nothing pending is refused with the newsroom\'s reasons; a lost answer whose re-read fails too stops as a service failure; neither stages again', async (t) => {
	let infoFails = false;
	// Fail get_case_info from the second read of the run that sets infoFails.
	let failAfter = Infinity;
	let newsroom: FakeEditorial | undefined;
	const at = await setup(t, {
		handlers: {
			start_publication_review: () => (infoFails ? { httpStatus: 502 } : { rejected: ['release_id: already stored'], category: 'conflict' }),
			get_case_info: (args, index) => (index > failAfter ? { httpStatus: 503 } : newsroom!.serve('get_case_info', args)),
		},
	});
	newsroom = at.newsroom;
	assert.deepEqual(await at.stage({ ids: [C1] }), { state: 'refused', reasons: ['release_id: already stored'] });
	infoFails = true;
	failAfter = at.newsroom.callsOf('get_case_info').length;
	await assert.rejects(at.stage({ ids: [C1] }), (error: Error) => error instanceof EditorialError && /HTTP 503/.test(error.message));
	assert.equal(at.tools().filter((tool) => tool === 'start_publication_review').length, 2, 'one call per run');
	assert.deepEqual(at.receipts, []);
});

test('a newsroom that does not list the release tools stops before any call (a service failure), and says so', async (t) => {
	const newsroom = await startFakeEditorial({ cases: [CASE], unlisted: ['start_publication_review'] });
	t.after(() => newsroom.close());
	const deps: ReleaseDeps = {
		client: new EditorialClient({ url: newsroom.url, token: newsroom.token, origins: [new URL(newsroom.url).origin] }),
		caseRef: CASE,
		caseDir: '/cases/case-a',
		runPackage: async () => assert.fail('nothing is recorded'),
		openReview: async () => assert.fail('nothing is opened'),
	};
	await assert.rejects(stageRelease(deps, { all: true }), /does not offer publication review yet \(it lists no start_publication_review tool\)/);
	assert.deepEqual(newsroom.calls, []);
	// Listing needs only the read tools.
	assert.deepEqual((await listRoots(deps)).roots, []);
});
