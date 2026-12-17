/**
 * Compares the two sides of a pull request with Wiredmap, and writes the result where people review it.
 *
 * It has no dependency and no build step: what runs is what is written here. The code of the pull request is never
 * executed, installed or imported. Wiredmap only reads it, and is installed in an empty folder of its own, so that
 * nothing in the repository, such as an .npmrc, can choose what gets installed.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const call = promisify(execFile);
const PACKAGE = "@rayansekkat/wiredmap";
const COMMIT = /^[0-9a-f]{40,64}$/;

/** A problem that the person can fix. It is shown without a stack trace. */
export class ActionError extends Error {}

/** Text of a workflow command. GitHub reads a new line as the start of another command. */
const escaped = (text) => String(text).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

export async function run({ env, install = installWiredmap, log = console.log, exit = (code) => (process.exitCode = code) }) {
  const input = (name) => (env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
  const output = (name, value) => env.GITHUB_OUTPUT && appendFileSync(env.GITHUB_OUTPUT, block(name, value));
  /** Set once the pull request is known, to say on it that its report is out of date. */
  let sayFailed = null;
  try {
    const when = input("comment") || "changes";
    if (!["changes", "always", "never"].includes(when)) throw new ActionError(`"comment" is ${JSON.stringify(when)}. Use "changes", "always" or "never".`);
    const failOnProtection = input("fail-on-protection") || "false";
    if (!["true", "false"].includes(failOnProtection)) throw new ActionError(`"fail-on-protection" is ${JSON.stringify(failOnProtection)}. Use "true" or "false".`);

    const event = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) : {};
    const github = api(env, input("token"));
    const number = event.pull_request?.number;
    const folder = resolve(env.GITHUB_WORKSPACE || ".", input("path") || ".");
    const versions = await chooseVersions({ env, event, folder, from: input("from"), github });
    if (versions.nothing) {
      log(`::notice::${escaped(versions.nothing)}`);
      return;
    }

    const marker = markerFor(relative(resolve(env.GITHUB_WORKSPACE || "."), folder).split(sep).join("/"));
    if (number && when !== "never" && env.GITHUB_EVENT_NAME !== "pull_request_target") {
      const page = `${env.GITHUB_SERVER_URL || "https://github.com"}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
      sayFailed = () => comment({ github, number, marker, isNeeded: false, text: `## The last version could not be compared\n\nNothing is known about what it changes. [The job](${page}) says what went wrong.\n` });
    }

    const cli = await install(input("version") || "latest", env);
    const out = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), "wiredmap-report-"));
    const shown = await execute(process.execPath, [cli, "diff", versions.from, versions.to, "--direct", "--markdown", "--path", folder, "--out", out], env);
    // A file could be named like a workflow command, and GitHub would obey a line that starts with one.
    const pause = randomUUID();
    log(`::group::Wiredmap\n::stop-commands::${pause}\n${shown.trimEnd()}\n::${pause}::\n::endgroup::`);

    const [report, json] = [join(out, "diff.md"), join(out, "diff.json")];
    const text = readFileSync(report, "utf8");
    const diff = JSON.parse(readFileSync(json, "utf8"));
    const { protectionsToCheck: toCheck, requestsToCheck, handlersToRead, functionsToRead } = diff.summary;
    const isInconclusive = diff.status === "inconclusive";
    output("status", diff.status);
    output("has-changes", String(diff.hasChanges));
    output("protections-to-check", String(toCheck));
    output("requests-to-check", String(requestsToCheck));
    output("code-to-read", String(handlersToRead + functionsToRead));
    output("report", report);
    output("json", json);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);

    // Nothing to compare is most often a wrong folder: the person who set this up has to know, and not every reviewer.
    const nothing = "No request was found in either version, so nothing was checked. Wiredmap reads Next.js, Express, NestJS and FastAPI. In a repository with several apps, give the folder of one of them in \"path\".";
    if (isInconclusive) log(`::warning::${escaped(nothing)}`);

    if (number && when !== "never") {
      try {
        log(await comment({ github, number, text, marker, isNeeded: when === "always" || diff.hasChanges || diff.status === "to-read" }));
      } catch (error) {
        // A pull request from a fork only gets a token that reads, which is how it should be.
        if (![401, 403, 404].includes(error.status)) throw error;
        const isFork = event.pull_request.head?.repo?.full_name !== event.pull_request.base?.repo?.full_name;
        log(`::notice::${escaped(`The report is in the summary of this job. ${isFork ? "It is not on the pull request, because GitHub gives pull requests from forks a token that can only read." : 'To have it on the pull request, give the job "permissions: pull-requests: write".'}`)}`);
      }
    }

    // A check that passes because it saw nothing would be worse than none.
    if (failOnProtection === "true" && isInconclusive) {
      log(`::error::${escaped(nothing)}`);
      exit(1);
    }
    if (failOnProtection === "true" && toCheck > 0) {
      log(`::error::${escaped(`${toCheck} protection(s) or middleware to check. "No longer found" is not proof that something was removed: read the lines in the report.`)}`);
      exit(1);
    }
  } catch (error) {
    // Without this, the comment would still show the result of an earlier version.
    await sayFailed?.().catch(() => {});
    log(`::error::${escaped(error instanceof ActionError ? error.message : (error.stack ?? error))}`);
    exit(1);
  }
}

/** Both commits, fetched if the checkout left them out. Their whole history is not needed. */
export async function chooseVersions({ env, event, folder, from, github }) {
  const git = async (...args) => (await execute("git", ["-C", folder, ...args], env)).trim();
  const has = (commit) => git("cat-file", "-e", `${commit}^{commit}`).then(() => true, () => false);
  const need = async (commit) => {
    if (!(await has(commit))) {
      await git("fetch", "--quiet", "--no-tags", "--depth=1", "origin", commit).catch(() => {
        throw new ActionError(`Commit ${commit.slice(0, 7)} is not in this checkout and could not be fetched. Add "fetch-depth: 0" to the actions/checkout step.`);
      });
    }
    return commit;
  };

  if (env.GITHUB_EVENT_NAME === "pull_request_target") {
    throw new ActionError('Use "on: pull_request". With "pull_request_target", a workflow holds a token that can write while it handles code from strangers, so this action does not run there.');
  }
  let head;
  try {
    head = await git("rev-parse", "--verify", "HEAD^{commit}");
  } catch (error) {
    throw new ActionError(/dubious ownership/.test(error.stderr ?? "") ? `Git does not trust this folder. Add a step before this one: git config --global --add safe.directory "$GITHUB_WORKSPACE"` : `There is no Git repository in ${folder}. Add an actions/checkout step before this one.`);
  }

  if (from) {
    if (from.startsWith("-")) throw new ActionError(`"from" is ${JSON.stringify(from)}, which is not a commit, a branch or a tag.`);
    const known = await git("rev-parse", "--verify", "--quiet", "--end-of-options", `${from}^{commit}`).catch(() => null);
    if (known) return { from: known, to: head };
    await git("fetch", "--quiet", "--no-tags", "--depth=1", "origin", from).catch(() => {
      throw new ActionError(`"${from}" is not a commit, a branch or a tag of this repository.`);
    });
    return { from: await git("rev-parse", "FETCH_HEAD^{commit}"), to: head };
  }

  const pull = event.pull_request;
  if (pull) {
    // GitHub checks out a trial merge. Its first parent is the branch that the pull request goes into, as it is now,
    // so the two differ by what the pull request brings and by nothing else.
    const written = (await git("cat-file", "-p", head)).split("\n\n")[0] ?? "";
    const parents = [...written.matchAll(/^parent ([0-9a-f]+)$/gm)].map((match) => match[1]);
    if (parents.length === 2 && (head === env.GITHUB_SHA || parents[1] === pull.head.sha)) return { from: await need(parents[0]), to: head };
    // The workflow checked out the branch itself: start where it left the other one.
    const { merge_base_commit: base } = await github("GET", `/compare/${pull.base.sha}...${pull.head.sha}`).catch((error) => {
      throw new ActionError(`${error.message}, so the start of this pull request is not known. Leave "ref" out of the actions/checkout step, or give the job "permissions: contents: read".`);
    });
    if (!COMMIT.test(base?.sha ?? "")) throw new ActionError("The branches of this pull request have no common commit.");
    return { from: await need(base.sha), to: head };
  }
  if (event.merge_group) return { from: await need(event.merge_group.base_sha), to: head };
  if (COMMIT.test(event.before ?? "")) {
    if (/^0+$/.test(event.before)) return { nothing: "This branch is new, so there is no earlier version to compare with." };
    return { from: await need(event.before), to: head };
  }
  throw new ActionError(`The event "${env.GITHUB_EVENT_NAME ?? "unknown"}" does not say what to compare with. Give it in "from".`);
}

/** Installed without running any script, in an empty folder. */
async function installWiredmap(version, env) {
  if (!/^(latest|\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?)$/.test(version)) throw new ActionError(`"version" is ${JSON.stringify(version)}. Use a version such as 0.5.0.`);
  const dir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), "wiredmap-tool-"));
  writeFileSync(join(dir, "package.json"), '{ "private": true }\n');
  const isWindows = process.platform === "win32";
  await execute(isWindows ? "npm.cmd" : "npm", ["install", `${PACKAGE}@${version}`, "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"], env, { cwd: dir, shell: isWindows }).catch((error) => {
    throw new ActionError(`Wiredmap ${version} could not be installed. ${(error.stderr || error.message || "").trim().slice(-600)}`);
  });
  return join(dir, "node_modules", ...PACKAGE.split("/"), "dist", "cli.js");
}

async function execute(file, args, env, options = {}) {
  try {
    const { stdout } = await call(file, args, { env: withoutInputs(env), maxBuffer: 256 * 1024 * 1024, ...options });
    return stdout;
  } catch (error) {
    if (args[1] === "diff") throw new ActionError(`Wiredmap stopped: ${(error.stderr || error.message).trim().slice(-2000)}`);
    throw error;
  }
}
/** The token stays in this process. */
const withoutInputs = (env) => Object.fromEntries(Object.entries(env).filter(([name]) => !/^INPUT_/i.test(name)));

function api(env, token) {
  const root = `${env.GITHUB_API_URL || "https://api.github.com"}/repos/${env.GITHUB_REPOSITORY}`;
  return async (method, path, body) => {
    for (let attempt = 1; ; attempt++) {
      const answer = await fetch(path === "/user" ? `${env.GITHUB_API_URL || "https://api.github.com"}/user` : `${root}${path}`, {
        method,
        headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "wiredmap-action", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (answer.ok) return answer.json();
      // Only reading is tried again: a comment could have been written before the answer was lost.
      if (answer.status >= 500 && attempt < 3 && method === "GET") {
        await new Promise((done) => setTimeout(done, attempt * 1000));
        continue;
      }
      throw Object.assign(new Error(`GitHub answered ${answer.status} to ${method} ${path}`), { status: answer.status });
    }
  };
}

/** Found again at the next push, so that a pull request has one comment and not one per commit. */
export const markerFor = (folder) => `<!-- wiredmap ${encodeURIComponent(folder).replaceAll("-", "%2D")} -->`;

export async function comment({ github, number, text, marker, isNeeded }) {
  const marked = [];
  for (let page = 1; ; page++) {
    const list = await github("GET", `/issues/${number}/comments?per_page=100&page=${page}`);
    marked.push(...list.filter((item) => item.body?.startsWith(marker)));
    if (list.length < 100) break;
  }
  // Anyone can write the marker in a comment of their own. Only one written by a bot counts, or by the owner of the token.
  let mine = marked.find((item) => item.user?.type === "Bot");
  if (!mine && marked.length > 0) {
    const me = await github("GET", "/user").catch(() => null);
    mine = me && marked.find((item) => item.user?.login === me.login);
  }
  const body = `${marker}\n${text}`;
  if (mine) {
    await github("PATCH", `/issues/comments/${mine.id}`, { body });
    return `Updated the comment: ${mine.html_url}`;
  }
  if (!isNeeded) return "There is nothing to review, so there is no comment.";
  return `Wrote a comment: ${(await github("POST", `/issues/${number}/comments`, { body })).html_url}`;
}

/** Values can hold new lines, and a fixed end mark could be one of them. */
function block(name, value) {
  const end = `end-${randomUUID()}`;
  return `${name}<<${end}\n${value}\n${end}\n`;
}
