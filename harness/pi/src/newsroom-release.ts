#!/usr/bin/env node
// Puts chosen admitted records of a newsroom case up for the newsroom's
// Publication Review, from a runtime without the Pi launcher:
//
//   NODE_USE_ENV_PROXY=1 node harness/pi/src/newsroom-release.ts {CASE_DIR} --list
//   NODE_USE_ENV_PROXY=1 node harness/pi/src/newsroom-release.ts {CASE_DIR} (--select ID... | --all)
//
// --list prints the case's current admitted claims, events and story arcs
// and which are in the latest approved release. --select stages a release
// of the chosen IDs, each pinned to its current version; --all stages every
// current root Field Press can keep. A pending release is reopened, never
// replaced. The review page opens in the browser; an editor approves or
// rejects the release there. Each release is a complete snapshot: records
// left out stop being public when it is approved.
//
// Settings, sign-in and output as newsroom-submit.ts. The outcome is one JSON
// object on stdout, without the review address.
//
// Exit codes: 0 listed, or the requested release is pending review; 3
// nothing staged, or not the requested release (the reasons are in the
// outcome); 4 the sign-in did not happen or was refused; 5 the service could
// not be used; 2 a usage or setting error, with the reason on stderr.
//
// It runs on Node's built-ins alone: no `npm install`.
import { statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { listRoots, stageRelease } from './editorial-release.ts';
import type { Selection } from './editorial-release.ts';
import { readCaseReference } from './editorial.ts';
import type { Redactor } from './log.ts';
import { Usage, newsroomSession, runCommand, written } from './newsroom-command.ts';
import type { CommandOptions } from './newsroom-command.ts';

const USAGE = 'usage: node harness/pi/src/newsroom-release.ts {CASE_DIR} (--list | --select ID... | --all)';
const RECORD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NEVER_SUBMITTED =
	'this case was never registered with the newsroom, so it has nothing to release. Submit its batch first (newsroom-submit.ts), and once the journalist has approved it in the newsroom, run this again.';

export type ReleaseArgs = { caseDir: string; mode: 'list' } | { caseDir: string; mode: 'stage'; selection: Selection };

// {CASE_DIR} then exactly one of --list, --select ID..., --all.
export function parseArgs(argv: readonly string[]): ReleaseArgs {
	const [caseArg, mode, ...rest] = argv;
	if (!caseArg || caseArg.startsWith('--')) throw new Usage(USAGE);
	const caseDir = resolve(caseArg);
	if (!statSync(caseDir, { throwIfNoEntry: false })?.isDirectory()) throw new Usage(`${caseArg} is not a case folder`);
	if (mode === '--list' && rest.length === 0) return { caseDir, mode: 'list' };
	if (mode === '--all' && rest.length === 0) return { caseDir, mode: 'stage', selection: { all: true } };
	if (mode === '--select' && rest.length > 0) {
		const wrong = rest.filter((id) => !RECORD_ID.test(id));
		if (wrong.length > 0) throw new Usage(`--select takes record IDs from --list; not one: ${wrong.slice(0, 5).map((id) => JSON.stringify(id.slice(0, 80))).join(', ')}`);
		return { caseDir, mode: 'stage', selection: { ids: [...new Set(rest.map((id) => id.toLowerCase()))] } };
	}
	throw new Usage(USAGE);
}

async function release(argv: readonly string[], env: NodeJS.ProcessEnv, options: CommandOptions, redactor: Redactor): Promise<number> {
	const args = parseArgs(argv);
	const { url, client, runPackage, openReview } = newsroomSession('newsroom-release', env, options, redactor);
	// The reference is checked before anything is sent; it is never written here.
	const reference = readCaseReference(args.caseDir, basename(args.caseDir), new URL(url).origin);
	const say = (outcome: unknown) => written(process.stdout, `${redactor.redact(JSON.stringify(outcome))}\n`);
	if (!reference?.confirmed) {
		await say({ state: 'refused', reasons: [NEVER_SUBMITTED] });
		return 3;
	}
	await client.connect();
	const deps = { client, caseRef: reference.case_ref, caseDir: args.caseDir, runPackage, openReview };
	const outcome = args.mode === 'list' ? await listRoots(deps) : await stageRelease(deps, args.selection);
	await say(outcome);
	return ['listed', 'staged', 'already_pending'].includes(outcome.state) ? 0 : 3;
}

// The command: its exit code, with everything it writes passed through the
// run's redactor. A tool error of the newsroom's service (a case it does
// not know, access denied) is exit 3: nothing was staged.
export function main(argv: readonly string[], env: NodeJS.ProcessEnv, options: CommandOptions = {}): Promise<number> {
	return runCommand('newsroom-release', 3, (redactor) => release(argv, env, options, redactor));
}

if (import.meta.main) process.exit(await main(process.argv.slice(2), process.env));
