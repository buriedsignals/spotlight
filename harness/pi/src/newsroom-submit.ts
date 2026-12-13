#!/usr/bin/env node
// Submits a newsroom case's approved batch from a runtime without the Pi
// launcher (a subscription desktop app running the skills):
//
//   NODE_USE_ENV_PROXY=1 node harness/pi/src/newsroom-submit.ts {CASE_DIR}
//
// It registers the case with the newsroom if it is not yet, sends the batch
// the member approved on the ingest page and records the receipts, with the
// same code the launcher runs (editorial.ts). The batch goes from this
// computer to the newsroom's service; it does not pass through a model.
//
// SPOTLIGHT_EDITORIAL_MCP_URL names the service and
// SPOTLIGHT_EDITORIAL_MCP_CLIENT_ID Spotlight's client ID there. The command
// signs in to the newsroom itself (editorial-auth.ts): when it needs a
// browser sign-in it prints one `SPOTLIGHT_SIGN_IN_URL: ` line on stderr and
// waits. It reads no token from the environment and prints none. The outcome
// is one JSON object on stdout, without the review address.
//
// Exit codes: 0 submitted, or already submitted by an earlier run (the
// outcome's state is `already_submitted`, and nothing is sent); 3 the batch
// was not accepted: the newsroom refused it, or an evidence file it cites
// must be fixed first (the reasons are in the outcome); 4 the sign-in did not
// happen or was refused; 5 the service could not be used; 2 anything else,
// with the reason on stderr.
//
// It runs on Node's built-ins alone: no `npm install`.
import { basename, resolve } from 'node:path';
import { ensureCaseRegistered, submitCase, submittedBatch } from './editorial.ts';
import type { HarnessConfig } from './config.ts';
import type { Redactor } from './log.ts';
import { TOKEN_ENV, Usage, newsroomSession, runCommand, written } from './newsroom-command.ts';
import type { CommandOptions } from './newsroom-command.ts';

export type SubmitOptions = CommandOptions;

async function submit(argv: readonly string[], env: NodeJS.ProcessEnv, options: SubmitOptions, redactor: Redactor): Promise<number> {
	if (!argv[0]) throw new Usage('usage: node harness/pi/src/newsroom-submit.ts {CASE_DIR}');
	const caseDir = resolve(argv[0]);
	const { url, client, runPackage, openReview } = newsroomSession('newsroom-submit', env, options, redactor);
	const caseId = basename(caseDir);
	// What ensureCaseRegistered reads of the launcher's configuration.
	const config = { caseDir, caseId, editorial: { url, tokenEnv: TOKEN_ENV, caseTitle: env.SPOTLIGHT_CASE_TITLE?.trim() || caseId } } as HarnessConfig;
	// A rerun after a completed submission sends nothing and needs no sign-in.
	const submitted = await submittedBatch(runPackage, caseDir);
	if (submitted !== undefined) {
		await written(process.stdout, `${redactor.redact(JSON.stringify({ state: 'already_submitted', batch_id: submitted }))}\n`);
		await written(process.stderr, `newsroom-submit: this case's batch was already submitted (batch ${submitted}); nothing was sent.\n`);
		return 0;
	}
	// Sign-in happens here, before the case is registered: a sign-in that
	// fails the first time leaves the case untouched.
	await client.connect();
	const { reference } = await ensureCaseRegistered(client, config, runPackage);
	const outcome = await submitCase({
		client,
		caseRef: reference.case_ref,
		caseDir,
		runPackage,
		// A browser that cannot be started does not hold the submission: the
		// notice points the member to the newsroom's home page.
		openReview,
	});
	await written(process.stdout, `${redactor.redact(JSON.stringify(outcome))}\n`);
	return outcome.state === 'submitted' ? 0 : 3;
}

// The command: its exit code, with everything it writes passed through the
// run's redactor. A tool error of the newsroom's service is exit 2.
export function main(argv: readonly string[], env: NodeJS.ProcessEnv, options: SubmitOptions = {}): Promise<number> {
	return runCommand('newsroom-submit', 2, (redactor) => submit(argv, env, options, redactor));
}

if (import.meta.main) process.exit(await main(process.argv.slice(2), process.env));
