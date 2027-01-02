# Hosted workflows in this fork

`.github/workflows/repack-refresh.yml` checks whether upstream has published a
stable skill release that this fork hasn't republished. If a reviewed
enrollment covers that release, it builds and validates a repack candidate.

**The workflow runs only by hand, and it cannot publish yet.** Its schedule is
commented out, and its publish job stops with an error before any write. See
[Turn it on](#turn-it-on) for what each step still needs.

**Even with every step there done, upstream releases will not flow through
unattended.** Each one waits for [its own reviewed enrollment](#enrollment).

## What a run does

1. The `verify` job, with read-only access, lists every upstream release and
   selects the highest stable `skill-vX.Y.Z`.
2. It reads this fork's `repack-v*` tags, releases, and `marketplace` branch.
   The release record on `marketplace` names a version. The last qualified
   publication is that version's published release, and its tag commit must have
   the same tree as the `marketplace` commit. The two commits differ once the
   branch has been [advanced](../adr/0005-marketplace-fast-forward.md). If
   nothing matches, the run fails.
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
the fork is up to date. A held run finishes green, so someone has to look at the
runs to notice one.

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

`repack-enrollment/` holds two files. `acceptance.json` names the upstream release
that they enroll. The pull request that adds or changes them is the enrollment's
review.

An enrollment needs no upstream sync. The build takes upstream's signed archive
and files from its release commit, not this fork's copy of them.

The two files are:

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

`exposure` lists every version already used that this fork's `repack-v*` tags
don't show: versions that consumers have seen, private deliveries included, and
those of withdrawn or failed candidates. The run adds the tags itself. The file
is public, so keep any version that must stay private out of it and ask the
owner how to proceed.

**Every new upstream release needs a new enrollment,** because `acceptance.json`
names one release. Until the new enrollment merges, runs report `held`.
`policy.json` does not pin the copied skill text, so it can stay the same when a
release changes only that text or the engine version.

Requiring an enrollment for every release is narrower than
[ADR 0002](../adr/0002-release-qualification.md), which lets an unchanged,
reviewed repacker publish a new verified upstream payload without another
downstream agent review of the copied payload. The ADR keeps launchers, hooks,
agents, page scripts, other executables, and literal origins enrolled and
reviewed.

**Open prerequisite for unattended refreshes:**
[#60](https://github.com/nisavid/impeccable/issues/60) covers the policy. Once
it's built, a release that changes only copied content needs no change to the
reviewed policy, unless it trips the skill file gate that #60 adds. A run would
still hold that release, because `acceptance.json` names one release, and #60
doesn't change that.

## Turn it on

The schedule is off because the committed `on:` block has no `schedule` key.
Each step below needs the owner's approval and is separate from the others.

**What activation waits for**

[#10](https://github.com/nisavid/impeccable/issues/10) names three
prerequisites. None is fully met as of 2026-12-31:

| Prerequisite | Current state |
| --- | --- |
| Reviewed release procedure | The repacker ([#9](https://github.com/nisavid/impeccable/issues/9), [#12](https://github.com/nisavid/impeccable/issues/12)) and publication commands ([#15](https://github.com/nisavid/impeccable/issues/15)) were reviewed before 4.10.0 was published. [#51](https://github.com/nisavid/impeccable/pull/51) has since changed the procedure, and so has [#56](https://github.com/nisavid/impeccable/pull/56), which also changed `scripts/repack.mjs` and shared modules, among them one that the publication scripts import. [#55](https://github.com/nisavid/impeccable/pull/55) and the advance route ([#30](https://github.com/nisavid/impeccable/issues/30)) have changed the publication scripts. No release has been qualified with the changed procedure, and the advance route has not been used on GitHub. [#58](https://github.com/nisavid/impeccable/pull/58) merged this workflow, and #10 stays open. The next repack also waits for [#42](https://github.com/nisavid/impeccable/issues/42), the review of upstream's newer launcher. |
| Repository integration controls | Rulesets protect `main` and existing `repack-v*` tags, and block deleting or force-pushing `marketplace`. The [publication commands](../repack-publication-commands.md) can advance `marketplace` by a fast-forward. [#30](https://github.com/nisavid/impeccable/issues/30) added that route, and no release has used it yet. |
| Initial route qualification | Only the Claude Desktop local route is qualified, for 4.10.0 ([#14](https://github.com/nisavid/impeccable/issues/14)). Open: ChatGPT delivery ([#18](https://github.com/nisavid/impeccable/issues/18), awaiting ChatGPT access), the other consumer routes ([#11](https://github.com/nisavid/impeccable/issues/11)), and the Codex edition in Codex ([#31](https://github.com/nisavid/impeccable/issues/31)). |

Hourly checks only read, so they would work without the last two. #10 makes no
exception for a read-only schedule, so **the owner decides whether hourly checks
may start before all three are met**. Publishing needs all three, unless the
owner narrows them.

**Manual checks**

The workflow has been on `main` since [#58](https://github.com/nisavid/impeccable/pull/58) merged on 2026-12-31.
Manual runs work only from `main`. Start one and read the result:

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

- The three prerequisites above are met, or the owner has narrowed them.
- An enrollment for the selected release is on `main`.
- The publication commands accept a workflow's token. Today they require the
  maintainer's own `gh` login and an approved digest for each act.
- The owner has decided that a workflow's token may advance `marketplace`.
  The commands can advance it, but
  [ADR 0005](../adr/0005-marketplace-fast-forward.md) keeps workflows off that
  route until then.
- The reviewed procedure says how a hosted run meets its approval, exposure, and
  qualification steps.
- A reviewed pull request replaces the publish job's last step with those
  commands.

Then the owner sets the variable:

```sh
gh variable set REPACK_REFRESH_PUBLISH -R nisavid/impeccable --body true
```

The publish job's token can write repository contents. It can't bypass the
rules on `main`, change an existing `repack-v*` tag, or delete or force-push
`marketplace`. It could still add commits to `marketplace`, and `contents: write`
could also edit or delete a published release or its assets.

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
2. Read the tags, the releases with their asset digests, and the `marketplace`
   commit. Then read the tree and parents of that commit and of the tag commits
   you compare it with:

   ```sh
   gh api repos/nisavid/impeccable/git/matching-refs/tags/repack-v --jq '.[] | [.ref, .object.sha] | @tsv'
   gh api --paginate repos/nisavid/impeccable/releases --jq '.[] | [.id, .tag_name, .name, .draft, (.assets[] | .name, .digest)] | @tsv'
   gh api repos/nisavid/impeccable/git/ref/heads/marketplace --jq .object.sha
   gh api 'repos/nisavid/impeccable/git/commits/<commit>' --jq '{tree: .tree.sha, parents: [.parents[].sha]}'
   ```

3. Read the release record at the interrupted version's tag commit:

   ```sh
   gh api -H 'Accept: application/vnd.github.raw+json' \
     'repos/nisavid/impeccable/contents/plugins/impeccable/RELEASE.json?ref=<tag-commit>' \
     | jq '{version: .allocation.version, reservationSha256, policySha256, procedureRevision}'
   ```

   Compare it with the evidence retained for the
   [publication commands](../repack-publication-commands.md): the request for the
   interrupted act, and the files it pins.

   | On GitHub | In the retained evidence |
   | --- | --- |
   | `reservationSha256` at the tag commit | The request's `candidate` |
   | `policySha256` at the tag commit | `policySha256` in the `candidateRecord` file |
   | `procedureRevision` at the tag commit | `procedureRevision` in the `candidateRecord` file |
   | The tag commit | `commit` in the `snapshotBinding` file |
   | The release's tag and title, if a release exists | `repack-v<version>` and `Impeccable <version>` |
   | The release asset's digest, if an asset exists | The request's `assetSha256` |

   Look for the release by its title and by the asset name
   `impeccable-<version>.zip` too. GitHub can reset a release's tag to an
   `untagged-` placeholder, and a run doesn't recognize such a release even if it
   is public.

   If `marketplace` already advanced, its commit must have the same tree as this
   tag commit, and its only parent must be the `previous` in the `marketplace`
   request. If it didn't, its commit must have the same tree as the tag commit of
   the previous published release. The commit IDs themselves can differ.

   Without the retained evidence, stop and ask the owner. Don't use the record of
   a hosted run instead. A run makes its own reservation, from an exposure list
   that lacks the reservations kept for releases prepared by hand, so its
   reservation and archive digests can differ even when nothing is wrong. A run's
   record applies only to a publication that the same run's `publish` job made,
   and no run can publish today.

4. If a release for this version has another tag or title, don't run `draft`: it
   could create a second release. Treat the release as possibly public, and ask
   the owner to approve the repair that the
   [publication commands](../repack-publication-commands.md) describe.

   If anything else differs, stop and ask the owner. Never move or delete a
   `repack-v*` tag, and never replace a published asset. If everything matches:

   - `release-unpublished`: do what is still missing, in this order, as the
     publication commands describe. Finish the draft. Add the
     [engine statement](../repack-procedure.md#reserve-one-version) to it and
     read it back. Qualify the draft. Then publish it. Each hosted write needs
     its own approval. The reason then becomes `marketplace-behind`.
   - `marketplace-behind`: run the `marketplace` command, with its own
     approval. Set `previous` to the `head` kept with the records of the last
     completed `marketplace` act, never to what the branch names now. For the
     first advance, it is the commit that the first release put on the branch,
     `2272c9838425c9e4fce9a763573a1d9294e4d4e0`: the branch `marketplace` and
     the tag `repack-v4.10.0` both name it, so verify that with the reads in
     step 2. If the branch names any other commit, or the record is missing,
     stop and ask the owner. The one exception is the settled recovery that the
     publication commands describe. If an earlier attempt was interrupted,
     settle it first, as they describe. Don't push to the branch by hand.
5. Once `marketplace` holds the release, enable the workflow and start a run.
   Confirm that `lastPublication.version` in its record is the recovered version
   and that `reason` is neither `release-unpublished` nor `marketplace-behind`.
   The outcome can still be `held` if upstream has a newer release.

**A rejected candidate** that already has a tag also shows up as
`release-unpublished`. Keep the tag, and don't publish the candidate. Its version
stays used. Runs hold until a higher version is published and on `marketplace`,
so the workflow can't build the next one itself. Ask the owner for the route to
the next version.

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
so check that Actions is enabled, the workflow's state, and its latest scheduled
runs:

```sh
gh api repos/nisavid/impeccable/actions/permissions --jq .enabled
gh api repos/nisavid/impeccable/actions/workflows/repack-refresh.yml --jq .state
gh run list -R nisavid/impeccable --workflow repack-refresh.yml --event schedule --limit 3
```

- `false` from the first command: Actions is off for the whole repository. Ask the
  owner before turning it on.
- `disabled_inactivity`: GitHub disables schedules in a public repository after
  60 days without repository activity. Run the `gh workflow enable` command
  above.
- `disabled_fork`: the schedule was never enabled in this fork. Enable it.
- `disabled_manually`: someone turned it off. Find out why first.
- `active` with no recent run: check [GitHub's status](https://www.githubstatus.com),
  then whether the account that last changed the schedule is still active. If it
  isn't, change the minute in the `cron` line from an active account, in a
  reviewed pull request.

After the fix, complete one manual run to catch up. The schedule is recovered only
when a later run with the event `schedule` completes.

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
| `repack-refresh.yml` | active | Keep. Added by [#58](https://github.com/nisavid/impeccable/pull/58). The only workflow for repack releases. It starts only by hand while its schedule is off. |

To read the current states:

```sh
gh api repos/nisavid/impeccable/actions/workflows --jq '.workflows[] | [.path, .state] | @tsv'
gh api repos/nisavid/impeccable/actions/permissions
gh api repos/nisavid/impeccable/actions/permissions/workflow
```
