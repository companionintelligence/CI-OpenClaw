// docker-publish.yml builds the image while the tests are still running. That is only safe
// while nothing can reach the registry before they pass, so hold the workflow to it.
//
// Reads the file as text: this suite runs without an install, so there is no YAML parser.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workflow = readFileSync(
  new URL("../.github/workflows/docker-publish.yml", import.meta.url),
  "utf8",
)
  .split("\n")
  .filter((line) => !/^\s*#/.test(line))
  .join("\n");

const [top, body] = workflow.split(/^jobs:$/m);
const jobs = Object.fromEntries(
  body
    .split(/^(?=  [\w-]+:$)/m)
    .filter((part) => part.trim())
    .map((part) => [part.match(/^  ([\w-]+):/)[1], part]),
);

test("the jobs are the ones these checks know about", () => {
  assert.deepEqual(Object.keys(jobs), ["plan", "test", "build", "publish"]);
});

test("only publish can write to the registry, and it waits for the tests and both builds", () => {
  assert.match(top, /^permissions:\n  contents: read$/m);
  for (const [name, job] of Object.entries(jobs)) {
    if (name !== "publish") assert.doesNotMatch(job, /:\s*write\b|write-all/, `${name} can write`);
  }
  assert.match(jobs.publish, /^      packages: write$/m);
  assert.match(jobs.publish, /^    needs: \[plan, test, build\]$/m);
  // always() or failure() here would let it run after a red suite.
  assert.match(jobs.publish, /^    if: needs\.plan\.outputs\.dry_run != 'true'$/m);
});

test("the tests and the builds use the same commit", () => {
  const ref = /^ +ref: \$\{\{ needs\.plan\.outputs\.revision \}\}$/m;
  assert.match(jobs.test, ref);
  assert.match(jobs.build, ref);
});

test("the Dockerfile has one stage, which is all the inline layer cache covers", () => {
  const dockerfile = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
  assert.equal(dockerfile.match(/^FROM\s/gim).length, 1);
});
