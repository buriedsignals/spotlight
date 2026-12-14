#!/usr/bin/env node
// Resolves the decision flags a newsroom reviewer handed back to the agent
// during Case Review, from a runtime without the Pi launcher:
//
//   NODE_USE_ENV_PROXY=1 node harness/pi/src/newsroom-resolve.ts {CASE_DIR} --list
//   NODE_USE_ENV_PROXY=1 node harness/pi/src/newsroom-resolve.ts {CASE_DIR} --send --revision N  < decisions JSON
//
// --list prints the flags the journalist saved as Amend or Investigate
// further on the review page that are not resolved yet: each flag's code,
// reason and excerpts, the reviewer's note, the claim, its assessments in the
// batch (earlier amendments in place, each with its assessment_id), the
// records a new assessment of the claim may rest on (basis_candidates) and the
// actions Spotlight can send for it, with the review revision and whether the
// case may research on the web. --send takes the journalist's decisions on
// stdin,
//
//   {"model": "...",
//    "decisions": [{"flag_id": "...", "action": "exclude | accept_with_reason | accept_with_amendments",
//                   "reason": "...",
//                   "assessment": {"verdict": "...", "confidence": "...", "rationale": "...",
//                                  "verification_methods": ["..."]},
//                   "assessment_id": "...",
//                   "add_assessment": {"verdict": "...", "confidence": "...", "rationale": "...",
//                                      "verification_methods": ["..."], "basis_ids": ["..."]},
//                   "add_key": "..."}]}
//
// With accept_with_amendments only, a decision either revises an assessment
// (`assessment`, the fields that change; `assessment_id` when the claim has
// several) or adds one (`add_assessment`; decisions sharing an `add_key` name
// one new assessment). `model` is the agent's model ID, required when an
// assessment is added. It sends them in one resolve_decision_flags request at
// revision N, records the receipt and opens the review page; the journalist
// approves there. It never changes the case's own fact-check.json.
//
// Settings, sign-in and output as newsroom-submit.ts. The outcome is one JSON
// object on stdout, without the review address.
//
// Exit codes: 0 listed, or the decisions were applied (a receipt not recorded
// or a page not opened is a `notice`, not a failure); 3 nothing applied: the
// review changed since it was listed (`stale`), the newsroom refused the
// request (`refused`, its text as written, with any address replaced by
// `[address removed]`), a lost answer that was not
// applied (`not_applied`), a case whose batch was never submitted or that
// changed since (`not_submitted`), or a tool error of the newsroom's service;
// 4 the sign-in did not happen or was refused; 5 the service could not be
// used (after a lost answer or a refusal, a review that could not be read again: the
// decisions may have been applied), or the case's own record could not be
// checked; 2 a usage or setting error, a decision the command will not send,
// or a case that could not record the resolution, with the reason on stderr
// and nothing sent.
//
// It runs on Node's built-ins alone: no `npm install`.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DecisionError, listFlags, parseDecisions, resolveFlags } from './editorial-resolve.ts';
import type { Decisions } from './editorial-resolve.ts';
import { CaseRecordError, readCaseReference, submittedBatch } from './editorial.ts';
import type { RunPackage } from './editorial.ts';
import type { Redactor } from './log.ts';
import { Usage, newsroomSession, runCommand, written } from './newsroom-command.ts';
import type { CommandOptions } from './newsroom-command.ts';

const USAGE = 'usage: node harness/pi/src/newsroom-resolve.ts {CASE_DIR} (--list | --send --revision N < decisions JSON)';
const CHECKOUT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const NEVER_SUBMITTED =
	'this case\'s batch was never submitted to the newsroom, or the case changed since it was, so Spotlight cannot tell which batch the reviewer handed flags back on. Submit the batch first (newsroom-submit.ts); a case changed after submitting must request ingestion again.';
// The most stdin --send reads.
const MOST_INPUT_BYTES = 4 * 1024 * 1024;

export type ResolveArgs = { caseDir: string; mode: 'list' } | { caseDir: string; mode: 'send'; revision: number };

// {CASE_DIR} then --list, or --send --revision N.
export function parseArgs(argv: readonly string[]): ResolveArgs {
	const [caseArg, ...rest] = argv;
	if (!caseArg || caseArg.startsWith('--')) throw new Usage(USAGE);
	const caseDir = resolve(caseArg);
	if (!statSync(caseDir, { throwIfNoEntry: false })?.isDirectory()) throw new Usage(`${caseArg} is not a case folder`);
	if (rest.length === 1 && rest[0] === '--list') return { caseDir, mode: 'list' };
	const send = rest.length === 3 && rest[0] === '--send' && rest[1] === '--revision' ? rest[2] : rest.length === 3 && rest[0] === '--revision' && rest[2] === '--send' ? rest[1] : undefined;
	if (send !== undefined) {
		if (!/^\d{1,9}$/.test(send)) throw new Usage('--revision takes the review_revision --list printed');
		return { caseDir, mode: 'send', revision: Number(send) };
	}
	throw new Usage(USAGE);
}

// Whether the case may research on the web: not in sensitive mode
// (SPOTLIGHT_SENSITIVE, or the checkout's AGENTS.md frontmatter) and not in
// a protected cases folder. The same rules as harness/pi/src/config.ts and
// scripts/protected_cases.py. Advice to the agent: only the Pi harness
// enforces it. `manifest`: the checkout's AGENTS.md, which a test replaces.
export function webResearchAllowed(caseDir: string, env: NodeJS.ProcessEnv, manifest: string = resolve(CHECKOUT_ROOT, 'AGENTS.md')): boolean {
	const parents = [dirname(caseDir)];
	try {
		parents.push(dirname(realpathSync(caseDir)));
	} catch {
		// only its name can say
	}
	if (parents.some((root) => basename(root) === 'cases_protected' || existsSync(resolve(root, '.spotlight-protected')))) return false;
	const setting = env.SPOTLIGHT_SENSITIVE?.trim().toLowerCase();
	if (setting === 'true') return false;
	if (setting && setting !== 'false') return false;
	let text = '';
	try {
		text = readFileSync(manifest, 'utf8');
	} catch {
		return true;
	}
	const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
	return !/^sensitive:\s*true\s*$/m.test(frontmatter);
}

async function readStdin(): Promise<string> {
	const parts: Buffer[] = [];
	let size = 0;
	for await (const part of process.stdin) {
		size += (part as Buffer).byteLength;
		if (size > MOST_INPUT_BYTES) throw new Usage(`the decisions on stdin are larger than ${MOST_INPUT_BYTES} bytes`);
		parts.push(part as Buffer);
	}
	return Buffer.concat(parts).toString('utf8');
}

// Before anything is sent, the case's own check that it could record the
// resolution (newsroom-package.py resolution-check), which also answers the
// batch the case submitted. A refusal is a Usage error (exit 2, nothing
// sent); a check that did not run to an answer is a CaseRecordError (exit 5).
export async function checkCaseCanRecord(runPackage: RunPackage, caseDir: string): Promise<string> {
	let result: Awaited<ReturnType<RunPackage>>;
	try {
		result = await runPackage(['resolution-check', caseDir]);
	} catch (error) {
		throw new CaseRecordError(`the case could not check that it can record a resolution: ${(error as Error).message}`);
	}
	if (result.code === 0) {
		let batchId: unknown;
		try {
			batchId = (JSON.parse(result.stdout) as Record<string, unknown>).batch_id;
		} catch {
			batchId = undefined;
		}
		if (typeof batchId === 'string' && batchId) return batchId;
		throw new CaseRecordError('the case could not say which batch it submitted');
	}
	const refused = /^newsroom-package: refused: (.+)$/m.exec(result.stderr)?.[1];
	if (result.code === 2 && refused) throw new Usage(`this case cannot record a resolution, so nothing was sent: ${refused.slice(0, 500)}`);
	throw new CaseRecordError(`the case could not check that it can record a resolution: ${(result.stderr || result.stdout).trim().slice(-1500)}`);
}

async function resolveCommand(argv: readonly string[], env: NodeJS.ProcessEnv, options: CommandOptions, input: () => Promise<string>, redactor: Redactor): Promise<number> {
	const args = parseArgs(argv);
	// The decisions are read and checked before any sign-in.
	let decisions: Decisions = { decisions: [] };
	if (args.mode === 'send') {
		try {
			decisions = parseDecisions(await input());
		} catch (error) {
			if (error instanceof DecisionError) throw new Usage(`nothing was sent: ${error.message}`);
			throw error;
		}
	}
	const { url, client, runPackage, openReview } = newsroomSession('newsroom-resolve', env, options, redactor);
	// The reference is checked before anything is sent; it is never written here.
	const reference = readCaseReference(args.caseDir, basename(args.caseDir), new URL(url).origin);
	const say = (outcome: unknown) => written(process.stdout, `${redactor.redact(JSON.stringify(outcome))}\n`);
	const batchId = reference?.confirmed
		? args.mode === 'send' ? await checkCaseCanRecord(runPackage, args.caseDir) : await submittedBatch(runPackage, args.caseDir)
		: undefined;
	if (!batchId) {
		await say({ state: 'not_submitted', reasons: [NEVER_SUBMITTED] });
		return 3;
	}
	await client.connect();
	const deps = { client, batchId, caseDir: args.caseDir, runPackage, openReview };
	if (args.mode === 'list') {
		await say(await listFlags(deps, webResearchAllowed(args.caseDir, env)));
		return 0;
	}
	let outcome;
	try {
		outcome = await resolveFlags(deps, args.revision, decisions.decisions, decisions.model);
	} catch (error) {
		if (error instanceof DecisionError) throw new Usage(`nothing was sent: ${error.message}`);
		throw error;
	}
	await say(outcome);
	return outcome.state === 'resolved' ? 0 : 3;
}

// The command: its exit code, with everything it writes passed through the
// run's redactor. A tool error of the newsroom's service (a batch it does
// not know, access denied) is exit 3: nothing was applied.
export function main(argv: readonly string[], env: NodeJS.ProcessEnv, options: CommandOptions = {}, input: () => Promise<string> = readStdin): Promise<number> {
	return runCommand('newsroom-resolve', 3, (redactor) => resolveCommand(argv, env, options, input, redactor));
}

if (import.meta.main) process.exit(await main(process.argv.slice(2), process.env));
