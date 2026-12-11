#!/usr/bin/env node
// newsroom-release.ts as the end-to-end tests run it (newsroom-under-test.ts).
import { main } from '../newsroom-release.ts';
import { runUnderTest } from './newsroom-under-test.ts';

await runUnderTest('newsroom-release', main);
