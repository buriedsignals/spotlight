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
// Exit codes: 0 submitted; 3 the batch was not accepted: the newsroom refused
// it, or an evidence file it cites must be fixed first (the reasons are in the
// outcome); 4 the sign-in did not happen or was refused; 5 the service
// could not be used; 2 anything else, with the reason on stderr.
//
// It runs on Node's built-ins alone: no `npm install`.
import { spawn } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EditorialClient, EditorialCredentialError, ensureCaseRegistered, isAllowedOrigin, stopsTheNewsroomCase, submitCase } from './editorial.ts';
import type { RunPackage } from './editorial.ts';
import { OAuthSession, SignInError, defaultTokenStore, refusePlainHttpThroughProxy, validClientId } from './editorial-auth.ts';
import type { TokenStore } from './editorial-auth.ts';
import type { HarnessConfig } from './config.ts';
import { Redactor } from './log.ts';
import { openInBrowser } from '../../review/session.mjs';

const CHECKOUT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
// The launcher's sign-in token. This command does not read it, and still
// keeps it from its children.
const TOKEN_ENV = 'SPOTLIGHT_EDITORIAL_MCP_TOKEN';
const CLIENT_ID_ENV = 'SPOTLIGHT_EDITORIAL_MCP_CLIENT_ID';

class Usage extends Error {}

// What a test replaces. The command itself passes none of these, and no
// setting of the environment reaches them.
export type SubmitOptions = {
	signInPorts?: readonly number[];
	signInTimeoutMs?: number;
	tokenStore?: TokenStore;
	// openInBrowser's own `spawn` and `which` (harness/review/session.mjs).
	browser?: { spawn?: unknown; which?: unknown };
	clock?: () => number;
};

function endpoint(env: NodeJS.ProcessEnv): { url: string; clientId: string } {
	const url = URL.parse(env.SPOTLIGHT_EDITORIAL_MCP_URL?.trim() ?? '');
	const loopback = !!url && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
	if (!url || url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) {
		throw new Usage('SPOTLIGHT_EDITORIAL_MCP_URL must be the newsroom\'s Editorial MCP: https, or http on a loopback address');
	}
	const clientId = env[CLIENT_ID_ENV]?.trim() ?? '';
	if (!validClientId(clientId)) {
		throw new Usage(`${CLIENT_ID_ENV} must be Spotlight's client ID at the newsroom: an https address with a path, which the newsroom gives you`);
	}
	refusePlainHttpThroughProxy(url.href, env);
	return { url: url.href, clientId };
}

// scripts/newsroom-package.py, the only writer of the newsroom case files.
// It never gets a token.
const packageRunner = (source: NodeJS.ProcessEnv): RunPackage => (args, input) =>
	new Promise((done, fail) => {
		const { [TOKEN_ENV]: _token, ...env } = source;
		const child = spawn(join(CHECKOUT_ROOT, 'scripts', 'spotlight-python'), [join(CHECKOUT_ROOT, 'scripts', 'newsroom-package.py'), ...args], { cwd: CHECKOUT_ROOT, env });
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (chunk) => (stdout += chunk));
		child.stderr.on('data', (chunk) => (stderr += chunk));
		child.on('error', fail);
		child.on('close', (code) => done({ code: code ?? 1, stdout, stderr }));
		child.stdin.end(input === undefined ? '' : JSON.stringify(input));
	});

const written = (stream: NodeJS.WriteStream, text: string) => new Promise<void>((done) => stream.write(text, () => done()));

async function submit(argv: readonly string[], env: NodeJS.ProcessEnv, options: SubmitOptions, redactor: Redactor): Promise<number> {
	if (!argv[0]) throw new Usage('usage: node harness/pi/src/newsroom-submit.ts {CASE_DIR}');
	const caseDir = resolve(argv[0]);
	const { url, clientId } = endpoint(env);
	const origins = [new URL(url).origin];
	const { [TOKEN_ENV]: _token, ...browserEnv } = env;
	const open = (address: string) => openInBrowser(address, { ...options.browser, env: browserEnv } as Parameters<typeof openInBrowser>[1]);
	const session = new OAuthSession({
		url,
		clientId,
		store: options.tokenStore ?? defaultTokenStore(url),
		redactor,
		ports: options.signInPorts,
		signInTimeoutMs: options.signInTimeoutMs,
		clock: options.clock,
		env,
		// The sign-in address holds no secret; the line is flushed before the wait.
		say: (line) => written(process.stderr, `${redactor.redact(line)}\n`),
		warn: (text) => void process.stderr.write(`newsroom-submit: ${redactor.redact(text)}\n`),
		openBrowser: open,
	});
	const client = new EditorialClient({ url, tokenSource: session, origins });
	const caseId = basename(caseDir);
	// What ensureCaseRegistered reads of the launcher's configuration.
	const config = { caseDir, caseId, editorial: { url, tokenEnv: TOKEN_ENV, caseTitle: env.SPOTLIGHT_CASE_TITLE?.trim() || caseId } } as HarnessConfig;
	const runPackage = packageRunner(env);
	// Sign-in happens here, before the case is registered: a sign-in that
	// fails the first time leaves the case untouched.
	await client.connect();
	const { reference } = await ensureCaseRegistered(client, config, runPackage);
	const outcome = await submitCase({
		client,
		caseRef: reference.case_ref,
		caseDir,
		runPackage,
		// A browser that cannot be started (a sandboxed shell, a headless
		// computer) does not hold the submission: the notice points the member
		// to the newsroom's home page.
		openReview: async (address) => (!isAllowedOrigin(origins, address) ? 'refused' : (await open(address)).ok ? 'opened' : 'failed'),
	});
	await written(process.stdout, `${redactor.redact(JSON.stringify(outcome))}\n`);
	return outcome.state === 'submitted' ? 0 : 3;
}

// The command: its exit code, with everything it writes passed through the
// run's redactor.
export async function main(argv: readonly string[], env: NodeJS.ProcessEnv, options: SubmitOptions = {}): Promise<number> {
	const redactor = new Redactor();
	try {
		return await submit(argv, env, options, redactor);
	} catch (caught) {
		const error = caught as Error;
		// Without the launcher there is no newsroom extension to sign in through.
		const message =
			error instanceof EditorialCredentialError && !(error instanceof SignInError)
				? 'the newsroom refused this sign-in for the request. Nothing more was sent. Run this again; if it happens again, the account may have no access to this newsroom.'
				: error.message;
		await written(process.stderr, `newsroom-submit: ${redactor.redact(message)}\n`);
		return error instanceof EditorialCredentialError ? 4 : stopsTheNewsroomCase(error) ? 5 : 2;
	}
}

if (import.meta.main) process.exit(await main(process.argv.slice(2), process.env));
