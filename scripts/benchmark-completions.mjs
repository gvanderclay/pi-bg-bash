// node scripts/benchmark-completions.mjs [alternate node_modules]
// Real Pi and real POSIX wrappers, no provider credentials or external service.
import { parallelJobs } from "../test/parallel.mjs";
import { version } from "../test/runtime.mjs";

console.log(`Pi ${version} on ${process.platform} / Node ${process.version}`);
const samples = [];
for (const jobs of [8, 32]) {
	for (let trial = 1; trial <= 3; trial++) {
		samples.push({ trial, ...await parallelJobs(jobs, { large: jobs === 32 }) });
	}
}
console.table(samples);
