// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { TTY_SIGNALS } from "@wasys-dev/unkernel/core/internals";
import { processSignal } from "../src/core/process-signal.ts";

test("numeric guest signals retain their Linux meanings", () => {
	assert.equal(processSignal(), undefined);
	assert.equal(processSignal("SIGTERM"), "SIGTERM");
	assert.equal(processSignal(1), "HUP");
	assert.equal(processSignal(9), "KILL");
	assert.equal(processSignal(10), "USR1");
	assert.equal(processSignal(15), "TERM");
	assert.equal(processSignal(17), "CHLD");
	assert.equal(processSignal(31), "SYS");
	for (const invalid of [0, 16, 32, -1, 1.5, NaN, Infinity])
		assert.throws(() => processSignal(invalid), RangeError);
	for (let n = 1; n <= 31; n++) {
		if (n === 16) continue;
		assert.ok((TTY_SIGNALS as readonly string[]).includes(processSignal(n)!));
	}
});
