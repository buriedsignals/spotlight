// What the newsroom commands for a runtime without the Pi launcher share
// (newsroom-submit.ts, and the commands after it): the endpoint settings, the
// sign-in session and its client, the package runner, and the mapping from
// an error to an exit code.
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EditorialClient, EditorialCredentialError, EditorialToolError, isAllowedOrigin, stopsTheNewsroomCase } from './editorial.ts';
import type { ReviewOpening, RunPackage } from './editorial.ts';
import { OAuthSession, SignInError, defaultTokenStore, refusePlainHttpThroughProxy, validClientId } from './editorial-auth.ts';
import type { TokenStore } from './editorial-auth.ts';
import { Redactor } from './log.ts';
import { openInBrowser } from '../../review/session.mjs';

const CHECKOUT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
// The launcher's sign-in token. These commands do not read it, and still
// keep it from their children.
export const TOKEN_ENV = 'SPOTLIGHT_EDITORIAL_MCP_TOKEN';
export const CLIENT_ID_ENV = 'SPOTLIGHT_EDITORIAL_MCP_CLIENT_ID';

// A setting or an argument is wrong: exit 2, nothing sent.
export class Usage extends Error {}

// What a test replaces. The commands themselves pass none of these, and no
// setting of the environment reaches them.
export type CommandOptions = {
	signInPorts?: readonly number[];
	signInTimeoutMs?: number;
	tokenStore?: TokenStore;
	// openInBrowser's own `spawn` and `which` (harness/review/session.mjs).
	browser?: { spawn?: unknown; which?: unknown };
	clock?: () => number;
};

export function endpoint(env: NodeJS.ProcessEnv): { url: string; clientId: string } {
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
export const packageRunner = (source: NodeJS.ProcessEnv): RunPackage => (args, input) =>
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

export const written = (stream: NodeJS.WriteStream, text: string) => new Promise<void>((done) => stream.write(text, () => done()));

// One run's newsroom connection. Nothing is sent until the caller calls
// client.connect().
export type NewsroomSession = {
	url: string;
	origins: string[];
	client: EditorialClient;
	runPackage: RunPackage;
	// Opens a review page on the newsroom's own endpoints. A browser that
	// cannot be started (a sandboxed shell, a headless computer) is 'failed':
	// the caller points the member to the newsroom's home page.
	openReview(address: string): Promise<ReviewOpening>;
};

// The client signs in through an OAuthSession whose lines go to stderr
// under `name`.
export function newsroomSession(name: string, env: NodeJS.ProcessEnv, options: CommandOptions, redactor: Redactor): NewsroomSession {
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
		warn: (text) => void process.stderr.write(`${name}: ${redactor.redact(text)}\n`),
		openBrowser: open,
	});
	return {
		url,
		origins,
		client: new EditorialClient({ url, tokenSource: session, origins }),
		runPackage: packageRunner(env),
		openReview: async (address) => (!isAllowedOrigin(origins, address) ? 'refused' : (await open(address)).ok ? 'opened' : 'failed'),
	};
}

// Runs a command and returns its exit code, with everything it writes passed
// through the run's redactor and its error on stderr under `name`: a sign-in
// that did not happen or was refused 4, the service or the case record
// unusable 5, a tool error of the newsroom's service `toolErrorExit`, and
// anything else 2.
export async function runCommand(name: string, toolErrorExit: number, body: (redactor: Redactor) => Promise<number>): Promise<number> {
	const redactor = new Redactor();
	try {
		return await body(redactor);
	} catch (caught) {
		const error = caught as Error;
		// Without the launcher there is no newsroom extension to sign in through.
		const message =
			error instanceof EditorialCredentialError && !(error instanceof SignInError)
				? 'the newsroom refused this sign-in for the request. Nothing more was sent. Run this again; if it happens again, the account may have no access to this newsroom.'
				: error.message;
		await written(process.stderr, `${name}: ${redactor.redact(message)}\n`);
		return error instanceof EditorialCredentialError ? 4 : stopsTheNewsroomCase(error) ? 5 : error instanceof EditorialToolError ? toolErrorExit : 2;
	}
}
