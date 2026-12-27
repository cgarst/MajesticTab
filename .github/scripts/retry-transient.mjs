// Re-runs the failed jobs of a workflow run when what failed is temporary: no hosted runner was available, or a
// download server refused or dropped us. Called by retry.yml. A run with any other failure is left alone.
// Try it on a past run without re-running anything: DRY_RUN=1 RUN_ID=<id> node .github/scripts/retry-transient.mjs
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const repo = process.env.GITHUB_REPOSITORY || 'cgarst/MajesticTab';
const runId = process.env.RUN_ID;
const dryRun = Boolean(process.env.DRY_RUN);
// by the attempt that failed: 10, 15, 20, 25, then 30 minutes
const waitMinutes = (attempt) => Math.min(30, 5 + 5 * attempt);

const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const api = (path) => JSON.parse(gh('api', `repos/${repo}/${path}`));

// Newer gh refuses a log with colour codes unless told to; older gh does not know the flag.
function jobLog(id) {
  const path = `repos/${repo}/actions/jobs/${id}/logs`;
  try {
    return gh('api', path, '--allow-escape-sequences');
  } catch {
    return gh('api', path);
  }
}

const NO_RUNNER = /was not acquired by Runner/i;
const NETWORK = [
  /status code (429|5\d\d) from server/i,
  /returned error: (429|5\d\d)/,
  /\b(ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b/,
  /Temporary failure resolving/,
];
// Jobs that only build. Publishing jobs upload to stores and releases, so a log match is not enough to repeat them.
const BUILD_JOB = /^(build|libre|store)\b/;

const run = api(`actions/runs/${runId}`);
const { jobs } = api(`actions/runs/${runId}/attempts/${run.run_attempt}/jobs?per_page=100`);

function matchesNetwork(id) {
  const log = jobLog(id);
  return NETWORK.some((pattern) => pattern.test(log));
}

let temporary = 0;
const other = [];
for (const job of jobs.filter((j) => j.conclusion === 'failure' || j.conclusion === 'cancelled')) {
  const notes = api(`check-runs/${job.id}/annotations`).map((a) => a.message).join('\n');
  if (NO_RUNNER.test(notes)) temporary++;
  // Cancelled for another reason: a person, a newer run or a failed sibling. The failures decide.
  else if (job.conclusion === 'cancelled') continue;
  else if (BUILD_JOB.test(job.name) && matchesNetwork(job.id)) temporary++;
  else other.push(job.name);
}

if (!temporary || other.length) {
  console.log(other.length ? `Not retrying: ${other.join(', ')} failed for a reason of its own.` : 'Not retrying: nothing temporary failed.');
  process.exit(0);
}
console.log(`${temporary} job(s) of run ${runId}, attempt ${run.run_attempt}, failed for a temporary reason.`);
if (dryRun) process.exit(0);

await sleep(waitMinutes(run.run_attempt) * 60_000);
// A newer run replaces this one. Re-running an old alpha would also cancel the newer one (they share a concurrency group).
const newest = api(`actions/workflows/${run.workflow_id}/runs?per_page=1`).workflow_runs[0];
if (String(newest.id) !== String(runId)) {
  console.log(`Not retrying: run ${newest.id} is newer.`);
  process.exit(0);
}
gh('run', 'rerun', String(runId), '--failed', '--repo', repo);
console.log('Re-running the failed jobs.');
