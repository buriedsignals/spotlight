// A token-store backend in a plain file, for tests only: it lets end-to-end
// runs share a stored sign-in across processes on any platform. Production
// code has no file backend; the lock, the probe and compare-before-write the
// tests run around this one are the production PersistentStore.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { StoreBackend } from '../editorial-auth.ts';

export class FileBackend implements StoreBackend {
	readonly lockPath: string;
	readonly #path: string;
	readonly #readOnly: boolean;

	// `readOnly`: readable but not writable, as the keychain is in a sandboxed shell.
	constructor(path: string, options: { readOnly?: boolean } = {}) {
		this.#path = path;
		this.#readOnly = options.readOnly ?? false;
		this.lockPath = `${path}.lock`;
	}

	#read(): Record<string, string> {
		try {
			return JSON.parse(readFileSync(this.#path, 'utf8')) as Record<string, string>;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
			throw error;
		}
	}

	#write(items: Record<string, string>): void {
		if (this.#readOnly) throw Object.assign(new Error('the test store is read-only'), { code: 'EPERM' });
		const temporary = `${this.#path}.${process.pid}.tmp`;
		writeFileSync(temporary, JSON.stringify(items), { mode: 0o600 });
		renameSync(temporary, this.#path);
	}

	async get(account: string): Promise<string | undefined> {
		return this.#read()[account];
	}

	async set(account: string, token: string): Promise<void> {
		this.#write({ ...this.#read(), [account]: token });
	}

	async delete(account: string): Promise<void> {
		const { [account]: _gone, ...rest } = this.#read();
		this.#write(rest);
	}

	async probe(): Promise<boolean> {
		if (this.#readOnly) return false;
		try {
			writeFileSync(`${this.#path}.probe`, '', { mode: 0o600 });
			rmSync(`${this.#path}.probe`, { force: true });
			return true;
		} catch {
			return false;
		}
	}
}
