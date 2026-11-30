// FN-8: CI used moving tags (actions/checkout@v5, setup-node@v5, setup-deno@v2) and a floating
// Deno (v2.x), so a tag moved upstream would run other code in CI. Every action is pinned to a
// full commit SHA with its version as a comment (Dependabot keeps both up to date), Deno to an
// exact version, and the token gets no permission unless a job asks for one.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '..', '.github/workflows');
const workflows = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]);

test('every action is pinned to a commit SHA, with its version as a comment', () => {
  for (const [f, text] of workflows) {
    for (const line of text.split('\n').filter((l) => /^\s*-?\s*uses:/.test(l))) {
      assert.match(line, /uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${f}: ${line.trim()}`);
    }
  }
});

test('Deno is an exact version', () => {
  for (const [f, text] of workflows) {
    for (const m of text.matchAll(/deno-version:\s*(\S+)/g)) assert.match(m[1], /^v?\d+\.\d+\.\d+$/, f);
  }
});

test('the token has no permission at workflow level; each job asks for read only', () => {
  for (const [f, text] of workflows) {
    assert.match(text, /^permissions: \{\}$/m, f);
    const jobs = text.slice(text.indexOf('\njobs:')).split(/\n  (?=[\w-]+:\n)/).slice(1);
    assert.ok(jobs.length > 0, f);
    for (const job of jobs) assert.match(job, /\n    permissions:\n      contents: read\n/, `${f}: ${job.split(':')[0]}`);
  }
});
