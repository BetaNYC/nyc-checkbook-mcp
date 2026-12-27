// #76: the server answers byte for byte as it did before all its tools moved to one low-level
// handler: the tool list, every tool with right, wrong, missing and extra arguments, unknown
// tools and methods, which of two calls sent together is answered first, each kind of Checkbook NYC failure, and the requests it would send, in what
// order and how far apart. With and without BetaNYC's local copy. The recording is
// test/fixtures/wire.jsonl; test/helpers/wire.mjs says how it was made and how to renew it. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FIXTURE, play } from "./helpers/wire.mjs";

test("#76: every answer on the wire is the recorded one, byte for byte", async () => {
  const want = readFileSync(FIXTURE, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
  const got = await play();
  for (const [i, w] of want.entries()) assert.deepEqual(got[i], w, `line ${i + 1}: ${w.run}: ${w.sent}`);
  assert.equal(got.length, want.length);
  // The recording holds what it should: both tool lists, each tool refused and answered.
  const lists = want.filter((x) => x.sent.includes('"tools/list"')).map((x) => JSON.parse(x.got).result.tools.map((t) => t.name));
  assert.deepEqual(lists.map((l) => [l.length, l.includes("sum_spending")]), [[13, false], [14, true]]);
  for (const name of lists[1]) {
    const answers = want.filter((x) => x.run === "copy" && x.sent.includes(`"name":"${name}"`));
    assert.ok(answers.some((x) => /Input validation error/.test(x.got)), `${name}: refused arguments`);
    if (!/^(smart_search|whats_changed|about_)/.test(name)) assert.ok(answers.some((x) => { const { result } = JSON.parse(x.got); return result?.content?.length > 0 && !result.isError; }), `${name}: an answer`);
  }
});
