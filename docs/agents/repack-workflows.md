# Hosted workflows in this fork

`.github/workflows/repack-refresh.yml` checks whether upstream has published a
stable skill release that this fork hasn't republished. If a reviewed
enrollment covers that release, it builds and validates a repack candidate.

**The workflow is not active, and it cannot publish yet.** Its schedule is
commented out, and its publish job stops with an error before any write. See
[Turn it on](#turn-it-on) for what each step still needs.

## What a run does

1. The `verify` job, with read-only access, lists every upstream release and
   selects the highest stable `skill-vX.Y.Z`.
2. It reads this fork's `repack-v*` tags, releases, and `marketplace` branch.
   The last qualified publication is the published release whose tag commit is
   the `marketplace` commit.
3. If upstream still serves the files that publication used, the run ends with
   `no-change`.
4. Otherwise it needs the [enrollment](#enrollment) for the selected release.
   With one, it downloads the two signed assets, exports the source files from
   the release commit, and runs `check`, `reserve`, `build` twice, and
   `validate` from `scripts/repack.mjs`. See the
   [repack procedure](../repack-procedure.md).
5. The `publish` job runs only for a `candidate`, and only when the repository
   variable `REPACK_REFRESH_PUBLISH` is `true`. It rebuilds the candidate, stops
   if the archive's SHA-256 differs, and then fails, because the publication
   commands have no hosted route.

| Outcome | Job | Meaning |
| --- | --- | --- |
| `no-change` | green | The last publication holds the selected release. |
| `candidate` | green, with a warning | A candidate passed every check. Nothing is published. |
| `held` | green, with a warning | A person has to act first. The reason is `enrollment-missing`, `enrollment-needed`, `release-unpublished`, or `marketplace-behind`. |
| `failed` | red | A check failed or an input changed. It says nothing about freshness. |

No outcome changes the last qualified publication. Only `no-change` shows that
the fork is up to date.

The job summary and log hold one JSON record: start and completion times,
selected inputs, procedure revision, outcome, last qualified publication, any
candidate's digests, and each request. GitHub keeps logs for 90 days here. A run
that is cancelled, times out, or fails before the check starts leaves no record;
its run page is the evidence.

Runs don't overlap. A running attempt is never cancelled, and at most one more
waits.

## Cost

The workflow costs nothing. Standard GitHub-hosted runners are free in a public
repository, and `ubuntu-latest` is one. The workflow stores no artifacts or
caches and uses no secrets, larger runners, or model calls. Making the
repository private would end the free runners.

## Enrollment

`repack-enrollment/` is not committed yet. It holds two files, and the pull
request that adds or changes them is the enrollment's review:

- `policy.json`, as the [repack procedure](../repack-procedure.md#enroll-the-supported-upstream-surface)
  defines it.
- `acceptance.json`, which ties that policy to one upstream release:

```json
{
  "schema": 1,
  "policySha256": "<SHA-256 of policy.json>",
  "upstream": {
    "releaseId": 123,
    "tag": "skill-vX.Y.Z",
    "tagObject": "<40 hex>",
    "commit": "<40 hex>"
  },
  "exposure": { "complete": true, "records": [{ "version": "4.9.1" }] }
}
```

`exposure` lists the versions that consumers have seen and that this fork's
`repack-v*` tags don't show. The run adds the tags itself. The file is public,
so keep any version that must stay private out of it and ask the owner how to
proceed.

The policy pins the hash of every Claude source file, so **every new upstream
release needs a new enrollment**. Until it merges, runs report `held`.

## Turn it on

The schedule is off because the committed `on:` block has no `schedule` key.
Each step below needs the owner's approval and is separate from the others.

**Manual checks**

1. Merge the workflow to `main`. Manual runs work only from there.
2. Run it and read the result:

```sh
gh workflow view repack-refresh.yml -R nisavid/impeccable
gh workflow run repack-refresh.yml -R nisavid/impeccable --ref main
gh run list -R nisavid/impeccable --workflow repack-refresh.yml --limit 5
gh run view <run-id> -R nisavid/impeccable --log
```

**Hourly checks**

1. In a reviewed pull request to `main`, uncomment these two lines in
   `repack-refresh.yml`, and update the workflow test in
   `tests/repack-refresh.test.mjs`, which fails while a schedule is present:

```yaml
  schedule:
    - cron: '23 * * * *'
```

2. After it merges, enable the workflow. GitHub disables scheduled workflows in
   forks by default.

```sh
gh workflow enable repack-refresh.yml -R nisavid/impeccable
gh api repos/nisavid/impeccable/actions/workflows/repack-refresh.yml --jq .state
```

3. Confirm that a run with the event `schedule` appears. Runs start at 23
   minutes past each hour, UTC. GitHub can delay or drop one.

**Publishing**

Leave `REPACK_REFRESH_PUBLISH` unset until all of these are true:

- An enrollment for the selected release is on `main`.
- The publication commands accept a workflow's token. Today they require the
  maintainer's own `gh` login and an approved digest for each act.
- [#30](https://github.com/nisavid/impeccable/issues/30) lets them advance the
  existing `marketplace` branch.
- The reviewed procedure says how a hosted run meets its approval, exposure, and
  qualification steps.
- A reviewed pull request replaces the publish job's last step with those
  commands.

Then the owner sets the variable:

```sh
gh variable set REPACK_REFRESH_PUBLISH -R nisavid/impeccable --body true
```

The publish job's token can write repository contents. It can't bypass the
rules on `main` or change an existing `repack-v*` tag. The `marketplace` branch
has no ruleset.

## Turn it off

```sh
gh workflow disable repack-refresh.yml -R nisavid/impeccable
gh run list -R nisavid/impeccable --workflow repack-refresh.yml --json databaseId,status
```

Disabling stops new runs, not current ones. Let a publishing run finish, or
cancel it and reconcile it as below. To stop only publishing, delete the
variable:

```sh
gh variable delete REPACK_REFRESH_PUBLISH -R nisavid/impeccable
```

To remove the schedule for good, comment its lines out again in a reviewed pull
request.

## Recover

**An interrupted check** needs no cleanup, because `verify` writes only to its
runner. Start another run.

**An interrupted publication** shows up as `release-unpublished` (a tag is newer
than the newest published release) or `marketplace-behind` (the newest published
release isn't on `marketplace`). Later runs hold until it is reconciled:

1. Disable the workflow, and wait until no run is in progress.
2. Read what exists:

```sh
gh api repos/nisavid/impeccable/git/matching-refs/tags/repack-v
gh release list -R nisavid/impeccable
gh api repos/nisavid/impeccable/git/ref/heads/marketplace
```

3. Compare the tag commit, the release asset's digest, and the `marketplace`
   commit with the candidate in the run's record.
4. If they match, finish the remaining acts with the reviewed publication
   commands. If any differs, stop and ask the owner. Never move or delete a
   `repack-v*` tag, and never replace a published asset.
5. Enable the workflow and confirm that a run reports `no-change`.

**A failed check** names its error in the record. Start one new run for a
network or GitHub error. If upstream changed a tag, asset, or commit, or a
digest or signature doesn't match, stop and ask the owner; don't edit the
enrollment to make the run pass.

**Hosted runs unavailable:** run the same check from a clean checkout of `main`.
The directory must not exist yet. The command only reads GitHub, and a token
isn't needed.

```sh
node scripts/repack-refresh.mjs <new-work-directory>
```

**Scheduled runs stopped:** a workflow that doesn't start can't report itself,
so check its state and its latest scheduled run:

```sh
gh api repos/nisavid/impeccable/actions/workflows/repack-refresh.yml --jq .state
gh run list -R nisavid/impeccable --workflow repack-refresh.yml --event schedule --limit 3
```

- `disabled_inactivity`: GitHub disables schedules in a public repository after
  60 days without repository activity. Run the `gh workflow enable` command
  above, then start one manual run to catch up.
- `disabled_fork`: the schedule was never enabled in this fork. Enable it.
- `disabled_manually`: someone turned it off. Find out why first.
- `active` with no recent run: check [GitHub's status](https://www.githubstatus.com),
  then whether the account that last changed the schedule is still active. If it
  isn't, change the minute in the `cron` line from an active account, in a
  reviewed pull request.

## Workflow inventory

Read on 2026-12-31. Actions is enabled for all actions, without required SHA
pinning. The default workflow token is read-only and can't approve pull
requests. The repository has no Actions secrets and no `release` environment.

| Workflow | State | Decision |
| --- | --- | --- |
| `ci.yml` | disabled | Not restored here. Its runners are upstream's; [#43](https://github.com/nisavid/impeccable/issues/43) covers this fork's CI. |
| `release-engine.yml` | disabled | Keep disabled. It releases upstream's engine. |
| `sheriff.yml` | disabled | Keep disabled. It works on upstream's issues and pull requests. |
| `sync-generated-output.yml` | disabled | Keep disabled. It writes generated output for upstream's release branches. |
| `release.yml`, `promote.yml` | active | Upstream's releases. They start only by hand and default to a dry run. Disabling both is recommended and is the owner's decision. |
| CodeQL and Copilot review | active | Managed by GitHub. Keep. |
| `repack-refresh.yml` | not on `main` yet | New, and the only workflow for repack releases. |

To read the current states:

```sh
gh api repos/nisavid/impeccable/actions/workflows --jq '.workflows[] | [.path, .state] | @tsv'
gh api repos/nisavid/impeccable/actions/permissions
gh api repos/nisavid/impeccable/actions/permissions/workflow
```
