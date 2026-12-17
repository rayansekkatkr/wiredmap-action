# Wiredmap for pull requests

**Know what a pull request actually changes.** This action tells reviewers which routes appear or go, which guard or middleware no longer runs around them, and which tables and services they now reach, with the file and line for each.

It works with Next.js, Express, NestJS and FastAPI. It is open source, needs no account and no API key, and your code stays on the runner.

```yaml
name: Architecture
on: pull_request

permissions:
  contents: read
  pull-requests: write

jobs:
  wiredmap:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: rayansekkatkr/wiredmap-action@v1
```

That is the whole setup. The comment looks like this, and the next pushes update it instead of adding another one:

> ## What this change does to the app
>
> **1 protection to check** · **1 handler to read** · 1 request added · New service: `Stripe`
>
> ### Protections and middleware to check
>
> - `requireAdmin` (middleware) is no longer found around 2 requests: `DELETE /orders/:id`, `PUT /orders/:id`  
>   It was at `src/orders.js:7, 8`.
>
> ### Code to read yourself
>
> This code changed. A condition written in it, such as a test on the owner of a row, is not compared.
>
> - `GET /orders` at `src/orders.js:5`
>
> ### Requests added
>
> - `POST /refunds` at `src/refunds.js:7`  
>   Reaches `MongoDB (Mongoose)`, `Stripe`, `writes Order`. It runs behind `requireUser`.

There is no comment when there is nothing to review. The report is always in the summary of the job.

When no request is found, for example because the folder is wrong or the framework is not one of the four, the report says that nothing could be compared, and the job shows a warning. It never takes that for a project that did not change.

> [!IMPORTANT]
> "No longer found" is not "removed". A protection can be set up in a way the scan does not read, and the report says so when part of the code could not be read. Treat each line as a place to look.

## Settings

| Input | Default | |
| --- | --- | --- |
| `path` | `.` | Folder to compare, such as one app of a monorepo. Each folder gets a comment of its own |
| `from` | the branch that the pull request goes into | Commit, branch or tag to compare with |
| `comment` | `changes` | `changes` comments only when something changed or has to be read. Also `always` and `never` |
| `fail-on-protection` | `false` | `true` makes the job fail when a protection or middleware needs a check, or when nothing could be compared. A protection whose code changed is in the report, and does not fail the job |
| `token` | the token of the job | Writes the comment |
| `version` | a fixed version | Version of Wiredmap to run, as published on npm |

| Output | |
| --- | --- |
| `status` | `changes`, `to-read`, `no-changes` or `inconclusive` |
| `has-changes` | `true` when something changed |
| `protections-to-check` | How many protections and middleware to check |
| `requests-to-check` | How many new requests reach data or a service with no protection recognised |
| `code-to-read` | How many handlers and functions to read |
| `report`, `json` | Paths of the report in Markdown and of the whole result in JSON |

On a `push`, the action compares with what was there before and writes to the summary. `fail-on-protection` is off by default because a check can only point at a line. Turn it on once you know what it reports on your project.

### Several apps in one repository

```yaml
    strategy:
      matrix:
        app: [apps/shop, apps/billing]
    steps:
      - uses: actions/checkout@v5
      - uses: rayansekkatkr/wiredmap-action@v1
        with:
          path: ${{ matrix.app }}
```

## Security

- **The code of a pull request is read and never executed.** Nothing in it is installed or imported.
- **Wiredmap is installed in an empty folder,** at a fixed version and without running install scripts. An `.npmrc` in the repository has no effect on it.
- **Names from the project are only ever shown as code.** A file or a route cannot add a link, mention someone or give orders to the runner.
- **Pull requests from forks** get a token that can only read, so their report is in the summary of the job and not in a comment. Do not work around this with `pull_request_target`: the action refuses to run there.
- The action is a few hundred lines in [`run.mjs`](run.mjs), without any dependency or build step. To be sure of what runs, use a full commit SHA in place of `v1`.

## Privacy

The comparison runs on your runner. The only outside calls are to npm, to install Wiredmap, and to GitHub, for the comment.

## More

[Wiredmap](https://rayansekkatkr.github.io/wiredmap/) also draws an [interactive map](https://rayansekkatkr.github.io/wiredmap/demo/) of the whole app, and compares two versions on your computer: `npx @rayansekkat/wiredmap diff`. What it can and cannot read is listed in its [current limits](https://github.com/rayansekkatkr/wiredmap#current-limits).

MIT License
