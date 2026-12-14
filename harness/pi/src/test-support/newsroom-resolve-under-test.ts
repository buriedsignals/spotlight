#!/usr/bin/env node
// newsroom-resolve.ts as the end-to-end tests run it (newsroom-under-test.ts).
// --send reads its decisions from this process's stdin, as the command does.
import { main } from '../newsroom-resolve.ts';
import { runUnderTest } from './newsroom-under-test.ts';

await runUnderTest('newsroom-resolve', main);
