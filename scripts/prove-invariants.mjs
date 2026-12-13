// Optional developer check. Each named proof must have consistent premises
// and no model satisfying its negated conclusion. Treat "unknown" as failure.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const file = fileURLToPath(new URL("../docs/invariants.smt2", import.meta.url));
const source = readFileSync(file, "utf8");
const names = Array.from(source.matchAll(/^\(echo "([^"]+)"\)$/gm), (match) => match[1]);
assert.ok(names.length > 0 && new Set(names).size === names.length, "Expected uniquely named proofs");

const result = execFileSync("z3", ["-smt2", file], { encoding: "utf8" }).trim().split(/\r?\n/);
for (const [i, name] of names.entries()) {
	const [label, premises, counterexample] = result.slice(3 * i, 3 * i + 3);
	assert.equal(label, name, "Unexpected solver output");
	assert.equal(premises, "sat", `Inconsistent or undecided assumptions for ${name}`);
	assert.equal(counterexample, "unsat", `Counterexample or undecided result for ${name}`);
	console.log(`✓ ${name}`);
}
assert.equal(result.length, 3 * names.length, "Unexpected trailing solver output");
console.log(`${names.length} model properties verified`);
