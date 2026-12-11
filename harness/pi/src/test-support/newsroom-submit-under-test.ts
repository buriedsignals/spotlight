#!/usr/bin/env node
// newsroom-submit.ts as the end-to-end tests run it (newsroom-under-test.ts).
import { main } from '../newsroom-submit.ts';
import { runUnderTest } from './newsroom-under-test.ts';

await runUnderTest('newsroom-submit', main);
