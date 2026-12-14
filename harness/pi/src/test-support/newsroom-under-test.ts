// A newsroom command as the end-to-end tests run it (newsroom-submit-under-test.ts,
// newsroom-release-under-test.ts, newsroom-resolve-under-test.ts): the command's own `main`, with the sign-in
// ports, the sign-in timeout, the token store and the browser opener taken
// from the entry's own environment. The command itself reads none of these
// variables.
//
//   SPOTLIGHT_TEST_SIGN_IN_PORTS       "port,port"
//   SPOTLIGHT_TEST_SIGN_IN_TIMEOUT_MS
//   SPOTLIGHT_TEST_STORE               a file store's path (FileBackend), or
//   SPOTLIGHT_TEST_KEYCHAIN            a throwaway keychain file (macOS)
//   SPOTLIGHT_TEST_STORE_READ_ONLY     "1": the file store cannot be written
//   SPOTLIGHT_TEST_LOCK_WAIT_MS        how long to wait for the store's lock
//   SPOTLIGHT_TEST_OPENER_LOG          where the stand-in browser opener
//                                      records its arguments
//   SPOTLIGHT_TEST_OPENER              "fail": the opener exits non-zero
//
// It refuses an Editorial MCP that is not on a loopback address, so a real
// sign-in never lands in a plain file.
import { appendFileSync } from 'node:fs';
import { KeychainBackend, MemoryStore, PersistentStore } from '../editorial-auth.ts';
import type { TokenStore } from '../editorial-auth.ts';
import type { CommandOptions } from '../newsroom-command.ts';
import { FileBackend } from './file-store.ts';

type Main = (argv: readonly string[], env: NodeJS.ProcessEnv, options: CommandOptions) => Promise<number>;

export async function runUnderTest(name: string, main: Main): Promise<never> {
	const own = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('SPOTLIGHT_TEST_')));
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SPOTLIGHT_TEST_')));

	const host = URL.parse(env.SPOTLIGHT_EDITORIAL_MCP_URL ?? '')?.hostname;
	if (host !== '127.0.0.1' && host !== '[::1]') {
		process.stderr.write(`${name}-under-test: refused: the test entry runs only against an Editorial MCP on a loopback address\n`);
		process.exit(2);
	}

	const lock = own.SPOTLIGHT_TEST_LOCK_WAIT_MS ? { waitMs: Number(own.SPOTLIGHT_TEST_LOCK_WAIT_MS), pollMs: 20 } : { pollMs: 20 };
	const tokenStore: TokenStore = own.SPOTLIGHT_TEST_KEYCHAIN
		? new PersistentStore(new KeychainBackend({ keychain: own.SPOTLIGHT_TEST_KEYCHAIN }), lock)
		: own.SPOTLIGHT_TEST_STORE
			? new PersistentStore(new FileBackend(own.SPOTLIGHT_TEST_STORE, { readOnly: own.SPOTLIGHT_TEST_STORE_READ_ONLY === '1' }), lock)
			: new MemoryStore();

	// Stands in for `open` / `xdg-open`: records what it was asked to open and
	// with what environment, and shows nothing.
	const browser = {
		which: () => '/spotlight-test/open',
		spawn: (command: string, args: string[], options: { env?: Record<string, string> }) => {
			if (own.SPOTLIGHT_TEST_OPENER_LOG) appendFileSync(own.SPOTLIGHT_TEST_OPENER_LOG, `${JSON.stringify({ command, args, env: options.env ?? {} })}\n`);
			return { exitCode: own.SPOTLIGHT_TEST_OPENER === 'fail' ? 1 : 0, once: () => undefined };
		},
	};

	process.exit(
		await main(process.argv.slice(2), env, {
			signInPorts: own.SPOTLIGHT_TEST_SIGN_IN_PORTS?.split(',').map(Number),
			signInTimeoutMs: own.SPOTLIGHT_TEST_SIGN_IN_TIMEOUT_MS ? Number(own.SPOTLIGHT_TEST_SIGN_IN_TIMEOUT_MS) : undefined,
			tokenStore,
			browser,
		}),
	);
}
