import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import YAML from "yaml";

type Issue = { number: number; pull_request?: { url: string } };
type Review = { user: { login: string } | null; body: string; state: string };

const repo = { owner: "owner", repo: "repo" };
const pull = { ...repo, pull_number: 52 };
const prRecord = (number: number): Issue => ({
  number,
  pull_request: { url: `https://api.github.com/repos/owner/repo/pulls/${number}` }
});

const path = new URL("../.github/workflows/greetings.yml", import.meta.url);
const workflow = YAML.parse(readFileSync(path, "utf8"));
const jobs = Object.values(workflow.jobs) as {
  steps: { env?: { PR_MESSAGE?: string }; with?: { script?: string } }[];
}[];
const step = jobs.flatMap(job => job.steps).find(step => step.with?.script);
const script = step?.with?.script;
const message = step?.env?.PR_MESSAGE;
assert.ok(script, "greetings workflow must have executable github-script code");
assert.ok(message, "greetings workflow must supply a PR_MESSAGE");

async function runGreeting(options: {
  state?: string;
  issues?: Issue[];
  reviews?: Review[];
  number?: string;
} = {}) {
  const writes: unknown[] = [];
  const github = {
    rest: {
      pulls: {
        get: async (args: unknown) => {
          assert.deepEqual(args, pull);
          return {
            data: {
              number: pull.pull_number,
              state: options.state ?? "open",
              user: { login: "contributor", type: "User" }
            }
          };
        },
        listReviews: "reviews",
        createReview: async (args: unknown) => { writes.push(args); }
      },
      issues: { listForRepo: "issues" }
    },
    paginate: async (method: string, args: unknown) => {
      if (method === "issues") {
        assert.deepEqual(args, { ...repo, creator: "contributor", state: "all", per_page: 100 });
        return options.issues ?? [prRecord(pull.pull_number)];
      }

      assert.equal(method, "reviews");
      assert.deepEqual(args, { ...pull, per_page: 100 });
      return options.reviews ?? [];
    }
  };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  await new AsyncFunction("github", "context", "core", "process", script)(
    github, { repo }, { info: () => {}, warning: () => {} },
    { env: { PR_NUMBER: options.number ?? String(pull.pull_number), PR_MESSAGE: message } }
  );
  return writes;
}

test("PR greeting submits a comment review for the first PR despite earlier issues and later PRs", async () => {
  const writes = await runGreeting({
    issues: [{ number: 39 }, prRecord(52), prRecord(60)]
  });
  assert.deepEqual(writes, [{ ...pull, event: "COMMENT", body: message }]);
});

test("PR greeting skips closed PRs", async () => {
  assert.deepEqual(await runGreeting({ state: "closed" }), []);
});

test("PR greeting skips an author with an earlier PR", async () => {
  const writes = await runGreeting({ issues: [prRecord(40), prRecord(52)] });
  assert.deepEqual(writes, []);
});

test("PR greeting skips an existing bot review with the same body", async () => {
  const writes = await runGreeting({
    reviews: [{ user: { login: "github-actions[bot]" }, body: message, state: "COMMENTED" }]
  });
  assert.deepEqual(writes, []);
});

test("PR greeting permits the same text from a contributor and different text from the bot", async () => {
  const writes = await runGreeting({
    reviews: [
      { user: { login: "contributor" }, body: message, state: "COMMENTED" },
      { user: { login: "github-actions[bot]" }, body: `${message}\nDifferent text`, state: "COMMENTED" }
    ]
  });
  assert.deepEqual(writes, [{ ...pull, event: "COMMENT", body: message }]);
});

test("PR greeting rejects malformed manual PR numbers before calling GitHub", async () => {
  for (const number of ["52-invalid", "0", "9007199254740992"]) {
    await assert.rejects(runGreeting({ number }), /PR number/);
  }
});
