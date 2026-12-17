import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { markerFor, run } from "../run.mjs";

/** Real repositories, the real command and a stand-in for GitHub. `WIREDMAP_CLI` runs a build that is not on npm yet. */
const version = readFileSync(new URL("../action.yml", import.meta.url), "utf8").match(/default: (\d+\.\d+\.\d+)/)[1];
const root = mkdtempSync(join(tmpdir(), "wiredmap-action-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
const folder = (name) => mkdtempSync(join(root, `${name}-`));
const IDENTITY = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "protocol.file.allow=always", "-c", "core.autocrlf=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...IDENTITY } }).trim();
const write = (dir, files) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
};
const commit = (dir) => {
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "x", "--allow-empty");
  return git(dir, "rev-parse", "HEAD");
};
const app = (guard, more = "") => `import express from "express";\nimport { requireAdmin } from "./guards.js";\nconst app = express();\napp.delete("/users/:id", ${guard}(req, res) => res.end());\n${more}app.listen(1);\n`;
const START = { "package.json": '{"dependencies":{"express":"5"}}', "guards.js": "export function requireAdmin(req, res, next) { next(); }\n", "app.js": app("requireAdmin, "), "other.js": "export const a = 1;\n" };

/** A repository where `main` went on after the pull request was opened, with the trial merge that GitHub makes. */
function pullRequest(change = { "app.js": app("") }, files = START) {
  const origin = folder("origin");
  git(origin, "init", "-q", "-b", "main");
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  write(origin, files);
  const start = commit(origin);
  git(origin, "switch", "-qc", "feature");
  write(origin, change);
  const head = commit(origin);
  git(origin, "switch", "-q", "main");
  write(origin, { "late.js": 'import express from "express"; const late = express(); late.get("/late", (req, res) => res.end()); late.listen(2);\n' });
  const base = commit(origin);
  git(origin, "switch", "-q", "--detach", "main");
  git(origin, "merge", "-q", "--no-ff", "-m", "merge", "feature");
  const merge = git(origin, "rev-parse", "HEAD");
  git(origin, "update-ref", "refs/pull/7/merge", merge);
  git(origin, "switch", "-q", "main");
  return { origin, start, head, base, merge };
}
/** What `actions/checkout` does: one commit, without what came before. */
function checkout(origin, commit) {
  const dir = folder("work");
  git(dir, "init", "-q");
  git(dir, "remote", "add", "origin", pathToFileURL(origin).href);
  git(dir, "fetch", "-q", "--depth=1", "origin", commit);
  git(dir, "checkout", "-q", "--detach", commit);
  return dir;
}

let server;
let github;
before(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => (body += part));
    request.on("end", () => {
      const { pathname, searchParams } = new URL(request.url, "http://x");
      github.calls.push(`${request.method} ${pathname}`);
      github.tokens.add(request.headers.authorization);
      const answer = (status, value) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (github.fails && request.method !== "GET") return answer(github.fails, {});
      if (pathname === "/user") return github.me ? answer(200, { login: github.me }) : answer(403, {});
      if (pathname.startsWith("/repos/acme/shop/compare/")) return answer(200, { merge_base_commit: { sha: github.mergeBase } });
      if (request.method === "GET") return answer(200, github.comments.slice((searchParams.get("page") - 1) * 100, searchParams.get("page") * 100));
      const { body: text } = JSON.parse(body);
      if (request.method === "PATCH") {
        const known = github.comments.find((item) => item.id === Number(pathname.split("/").pop()));
        known.body = text;
        return answer(200, known);
      }
      const made = { id: github.comments.length + 1, body: text, html_url: "https://github.com/acme/shop/pull/7#1", user: github.me ? { type: "User", login: github.me } : { type: "Bot", login: "github-actions[bot]" } };
      github.comments.push(made);
      return answer(201, made);
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
});
after(() => server.close());
const reset = (more = {}) => (github = { calls: [], comments: [], tokens: new Set(), ...more });

async function act(dir, { event = {}, name = "pull_request", inputs = {}, sha, install } = {}) {
  const work = folder("run");
  write(work, { "event.json": JSON.stringify(event), output: "", summary: "" });
  const lines = [];
  let code = 0;
  const env = {
    ...process.env,
    GITHUB_EVENT_NAME: name,
    GITHUB_EVENT_PATH: join(work, "event.json"),
    GITHUB_OUTPUT: join(work, "output"),
    GITHUB_STEP_SUMMARY: join(work, "summary"),
    GITHUB_WORKSPACE: dir,
    GITHUB_REPOSITORY: "acme/shop",
    GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
    GITHUB_SHA: sha,
    RUNNER_TEMP: work,
    INPUT_TOKEN: "ghs_secret",
    INPUT_VERSION: version,
    ...Object.fromEntries(Object.entries(inputs).map(([key, value]) => [`INPUT_${key.toUpperCase()}`, value])),
  };
  await run({ env, log: (line) => lines.push(line), exit: (value) => (code = value), ...(install ? { install } : process.env.WIREDMAP_CLI ? { install: async () => process.env.WIREDMAP_CLI } : {}) });
  const output = Object.fromEntries([...readFileSync(join(work, "output"), "utf8").matchAll(/^([\w-]+)<<(\S+)\n([^]*?)\n\2$/gm)].map(([, key, , value]) => [key, value]));
  return { code, log: lines.join("\n"), summary: readFileSync(join(work, "summary"), "utf8"), output };
}
const eventOf = ({ base, head }, fork = false) => ({ pull_request: { number: 7, base: { sha: base, repo: { full_name: "acme/shop" } }, head: { sha: head, repo: { full_name: fork ? "bob/shop" : "acme/shop" } } } });

describe("a pull request", { timeout: 300_000 }, () => {
  it("gets one comment, with what it changes and not what the other branch did", async () => {
    reset();
    const pull = pullRequest();
    const dir = checkout(pull.origin, pull.merge);
    const first = await act(dir, { event: eventOf(pull), sha: pull.merge });
    assert.equal(first.code, 0, first.log);
    assert.equal(github.comments.length, 1);
    const { body } = github.comments[0];
    assert.match(body, /^<!-- wiredmap  -->\n## What this change does to the app/);
    assert.match(body, /`requireAdmin` \(middleware\) is no longer found around 1 request: `DELETE \/users\/:id`/);
    assert.doesNotMatch(body, /late/);
    assert.match(first.summary, /no longer found around/);
    assert.deepEqual([first.output["has-changes"], first.output["protections-to-check"]], ["true", "1"]);
    assert.ok(existsSync(first.output.report) && existsSync(first.output.json));
    assert.equal(git(dir, "status", "--porcelain"), "");
    assert.doesNotMatch(first.log, /ghs_secret/);

    // A new push that puts the guard back changes the comment, and adds none.
    github.comments.unshift(...Array.from({ length: 120 }, (_, index) => ({ id: 1000 + index, body: "Hello", user: { type: "User" } })));
    const fixed = pullRequest({ "other.js": "export const a = 2;\n" });
    await act(checkout(fixed.origin, fixed.merge), { event: eventOf(fixed), sha: fixed.merge });
    assert.equal(github.comments.length, 121);
    assert.match(github.comments[120].body, /No change found in what could be compared/);
  });
  it("gets none when nothing changed, unless asked for", async () => {
    const pull = pullRequest({ "other.js": "export const a = 2;\n" });
    const dir = checkout(pull.origin, pull.merge);
    reset();
    assert.match((await act(dir, { event: eventOf(pull), sha: pull.merge })).summary, /No change found in what could be compared/);
    assert.equal(github.comments.length, 0);
    await act(dir, { event: eventOf(pull), sha: pull.merge, inputs: { comment: "always" } });
    assert.equal(github.comments.length, 1);
    reset();
    await act(dir, { event: eventOf(pull), sha: pull.merge, inputs: { comment: "never" } });
    assert.deepEqual(github.calls, []);
  });
  it("is compared from where it left the other branch when its own last commit is checked out", async () => {
    const pull = pullRequest();
    reset({ mergeBase: pull.start });
    const { code, summary, log } = await act(checkout(pull.origin, pull.head), { event: eventOf(pull), sha: pull.merge });
    assert.equal(code, 0, log);
    assert.match(summary, /`requireAdmin`/);
    assert.doesNotMatch(summary, /late/);
  });
  it("from a fork passes, and has its report in the summary", async () => {
    reset({ fails: 403 });
    const pull = pullRequest();
    const { code, log, summary } = await act(checkout(pull.origin, pull.merge), { event: eventOf(pull, true), sha: pull.merge });
    assert.equal(code, 0);
    assert.match(log, /pull requests from forks a token that can only read/);
    assert.match(summary, /`requireAdmin`/);
  });
  it("says which permission is missing", async () => {
    reset({ fails: 403 });
    const pull = pullRequest();
    const { code, log } = await act(checkout(pull.origin, pull.merge), { event: eventOf(pull), sha: pull.merge });
    assert.equal(code, 0);
    assert.match(log, /pull-requests: write/);
  });
  it("does not take over a comment that someone else marked", async () => {
    const fake = { id: 50, body: `${markerFor("")}\nAll good!`, user: { type: "User", login: "mallory" } };
    const pull = pullRequest();
    const dir = checkout(pull.origin, pull.merge);
    reset({ comments: [fake] });
    await act(dir, { event: eventOf(pull), sha: pull.merge });
    assert.deepEqual([github.comments.length, fake.body.endsWith("All good!")], [2, true]);
    // With a token of one's own, the comment is found again by its author.
    reset({ comments: [fake], me: "rayan" });
    await act(dir, { event: eventOf(pull), sha: pull.merge });
    await act(dir, { event: eventOf(pull), sha: pull.merge });
    assert.deepEqual([github.comments.length, fake.body.endsWith("All good!")], [2, true]);
  });
  it("gets a comment when only the code of a handler changed, because an owner check could have gone", async () => {
    reset();
    const pull = pullRequest({ "app.js": app("requireAdmin, ").replace("res.end()", "res.send('bye')") });
    const { output } = await act(checkout(pull.origin, pull.merge), { event: eventOf(pull), sha: pull.merge });
    assert.deepEqual([output.status, output["has-changes"], output["code-to-read"]], ["to-read", "false", "1"]);
    assert.match(github.comments[0].body, /\*\*1 handler to read\*\*/);
  });
  it("warns when no request was found, and does not pass as a check", async () => {
    reset();
    const pull = pullRequest({ "other.js": "export const a = 2;\n" });
    const dir = checkout(pull.origin, pull.merge);
    const docs = { "docs/a.js": "export const a = 1;\n" };
    const other = pullRequest(docs);
    const work = checkout(other.origin, other.merge);
    const { code, log, output, summary } = await act(work, { event: eventOf(other), sha: other.merge, inputs: { path: "docs" } });
    assert.deepEqual([code, output.status, github.comments.length], [0, "inconclusive", 0]);
    assert.match(log, /::warning::No request was found/);
    assert.match(summary, /## Nothing could be compared/);
    assert.equal((await act(work, { event: eventOf(other), sha: other.merge, inputs: { path: "docs", "fail-on-protection": "true" } })).code, 1);
    assert.equal((await act(dir, { event: eventOf(pull), sha: pull.merge })).output.status, "no-changes");
  });
  it("does not keep the result of an earlier version when the comparison fails", async () => {
    reset();
    const pull = pullRequest();
    const dir = checkout(pull.origin, pull.merge);
    await act(dir, { event: eventOf(pull), sha: pull.merge });
    const { code, log } = await act(dir, { event: eventOf(pull), sha: pull.merge, install: async () => join(root, "missing.js") });
    assert.equal(code, 1);
    assert.match(log, /::error::Wiredmap stopped/);
    assert.equal(github.comments.length, 1);
    assert.match(github.comments[0].body, /## The last version could not be compared/);
    assert.doesNotMatch(github.comments[0].body, /requireAdmin/);
    // And says nothing on a pull request that had no comment.
    reset();
    await act(dir, { event: eventOf(pull), sha: pull.merge, install: async () => join(root, "missing.js") });
    assert.equal(github.comments.length, 0);
  });
  it("fails only when asked to", async () => {
    reset();
    const pull = pullRequest();
    const dir = checkout(pull.origin, pull.merge);
    const { code, log } = await act(dir, { event: eventOf(pull), sha: pull.merge, inputs: { "fail-on-protection": "true" } });
    assert.equal(code, 1);
    assert.match(log, /::error::1 protection\(s\) or middleware to check/);
    const safe = pullRequest({ "other.js": "export const a = 2;\n" });
    assert.equal((await act(checkout(safe.origin, safe.merge), { event: eventOf(safe), sha: safe.merge, inputs: { "fail-on-protection": "true" } })).code, 0);
  });
  it("tells when a Next.js layout stops asking who is there", async () => {
    reset();
    const layout = (check) => `import { auth } from "@/auth";\nimport { redirect } from "next/navigation";\nexport default async function Layout({ children }) {\n  const session = await auth();\n${check}  return children;\n}\n`;
    const files = { "package.json": '{"dependencies":{"next":"15","next-auth":"5"}}', "auth.js": 'import NextAuth from "next-auth";\nexport const { auth } = NextAuth({ providers: [] });\n', "app/account/page.js": "export default function Page() { return null; }\n", "app/account/layout.js": layout('  if (!session) redirect("/login");\n') };
    const pull = pullRequest({ "app/account/layout.js": layout("") }, files);
    const { code, log } = await act(checkout(pull.origin, pull.merge), { event: eventOf(pull), sha: pull.merge });
    assert.equal(code, 0, log);
    assert.equal(github.comments.length, 1);
    assert.match(github.comments[0].body, /the code of 1 protection changed/);
    assert.match(github.comments[0].body, /`app\/account\/layout\.js` \(layout\)/);
  });
  it("cannot give orders to the runner through the name of a route", async () => {
    reset();
    const pull = pullRequest({ "app.js": app("requireAdmin, ", 'app.get("/x\\n::error::taken", (req, res) => res.end());\n') });
    const { log } = await act(checkout(pull.origin, pull.merge), { event: eventOf(pull), sha: pull.merge });
    const [, pause, inside] = log.match(/::stop-commands::(\S+)\n([^]*)\n::\1::/);
    assert.ok(pause.length > 30 && !inside.includes(pause));
    assert.doesNotMatch(log.replace(inside, ""), /taken/);
  });
});

describe("other events", { timeout: 300_000 }, () => {
  it("compares a push with what was there before", async () => {
    reset();
    const pull = pullRequest();
    const { summary, code } = await act(checkout(pull.origin, pull.head), { name: "push", event: { before: pull.start }, sha: pull.head });
    assert.equal(code, 0);
    assert.match(summary, /`requireAdmin`/);
    assert.deepEqual(github.calls, []);
  });
  it("has nothing to say about a new branch", async () => {
    const pull = pullRequest();
    const { code, log, summary } = await act(checkout(pull.origin, pull.head), { name: "push", event: { before: "0".repeat(40) } });
    assert.deepEqual([code, summary], [0, ""]);
    assert.match(log, /This branch is new/);
  });
  it("compares with the branch, tag or commit it is given", async () => {
    const pull = pullRequest();
    const dir = checkout(pull.origin, pull.merge);
    for (const from of ["main", pull.start]) assert.match((await act(dir, { name: "workflow_dispatch", inputs: { from } })).summary, /`requireAdmin`/);
    const { code, log } = await act(dir, { name: "workflow_dispatch", inputs: { from: "nope" } });
    assert.equal(code, 1);
    assert.match(log, /"nope" is not a commit, a branch or a tag/);
  });
  it("explains what it cannot do, without a stack trace", async () => {
    const pull = pullRequest();
    const dir = checkout(pull.origin, pull.merge);
    for (const [options, message] of [
      [{ name: "pull_request_target", event: eventOf(pull) }, /Use "on: pull_request"/],
      [{ name: "workflow_dispatch" }, /Give it in "from"/],
      [{ event: eventOf(pull), inputs: { comment: "yes" } }, /"comment" is "yes"/],
      [{ event: eventOf(pull), inputs: { "fail-on-protection": "maybe" } }, /"fail-on-protection" is "maybe"/],
      [{ name: "workflow_dispatch", inputs: { from: "--upload-pack=touch x" } }, /"from" is/],
    ]) {
      const { code, log } = await act(dir, options);
      assert.equal(code, 1);
      assert.match(log, message);
      assert.doesNotMatch(log, /run\.mjs/);
    }
    const { log } = await act(folder("empty"), { event: eventOf(pull) });
    assert.match(log, /Add an actions\/checkout step/);
  });
});

describe("the version to install", () => {
  it("is never taken as anything else than a version", async () => {
    const pull = pullRequest();
    const dir = checkout(pull.origin, pull.merge);
    const kept = process.env.WIREDMAP_CLI;
    delete process.env.WIREDMAP_CLI;
    try {
      for (const bad of ["file:../x", "1.0.0 && touch x", "../../x", "npm:other@1.0.0"]) assert.match((await act(dir, { event: eventOf(pull), sha: pull.merge, inputs: { version: bad } })).log, /Use a version such as/);
    } finally {
      if (kept) process.env.WIREDMAP_CLI = kept;
    }
  });
});
