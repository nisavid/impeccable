# Advance the hosted marketplace branch by fast-forward

A later release advances the hosted `marketplace` branch by a fast-forward. The route creates one new commit on GitHub, the **advance commit**: its tree is the qualified snapshot's tree, its only parent is the branch's current head, and its author, committer (name, email, and date), and message come from the snapshot commit, so no new public text is written. It then moves `refs/heads/marketplace` to that commit with a non-forced update.

Every snapshot written by `commit` is a root commit ([ADR 0003](0003-claude-desktop-local-route.md)), so moving `marketplace` directly from one snapshot commit to the next can never be a fast-forward. The earlier disabled design used a forced, leased Git push, which created these requirements: proving ownership of dropped commits, authorizing each removal, managing a Git push credential, and taking an exception to the rule against force-push on each release. A fast-forward avoids all of those problems because it removes nothing, forces nothing, and makes no Git push.

Because this route neither pushes nor removes commits, Versionkeeping and the four dormant operations (`plan-marketplace`, `plan-versionkeeping`, `marketplace-reviewed`, and `marketplace-recover`) were removed. Versionkeeping's planner and executor exist to make a leased push that may drop commits safe; this route needs no ownership list, removal list, or issued Versionkeeping manifest, so `taskOwned` and `removals` were removed with `plan-marketplace`. Removing `repack-versionkeeping-binding.mjs` also removed its dormant `versionkeepingEnvironment()` helper, which copied the caller's environment, apart from `PYTHON*` variables and one Versionkeeping setting, into a child process and could forward token variables.

An offline test with real Git shows the graph facts. From a branch at root commit `S0`, a non-forced push of an unrelated root `S1` is rejected and leaves the branch at `S0`. A commit with `S1`'s tree and the single parent `S0` is accepted, and a clone at `S0` fast-forwards to it with `pull --ff-only` and sees `S1`'s files. How Claude Code or Codex updates a marketplace (by pulling or by resetting) has not been observed. A fast-forward works for both, whereas a forced move to an unrelated root works only for resetting. #11 covers the ChatGPT, Codex, and automatic account-delivery routes, not Claude Code. No ticket yet observes Claude Code following the branch across an advance.

## Route, writes, and readbacks

The operation stays `marketplace`; the [publication commands](../repack-publication-commands.md) give the full request fields, evidence pins, pre-write checks, and invocation steps. Both `check` and the `marketplace` act refuse a marketplace request that has no `previous`. Only an explicit `previous: null` creates the branch. Any other value must be a full commit ID (40 lowercase hex characters) other than `target`, so the approved request digest binds `previous`. `check` makes no hosted read.

All pre-write checks fail closed with nothing written. The route runs the create-path checks and verifies the candidate catalog and unsigned root snapshot commit in isolated objects, reading tree ID `T` and commit metadata. Rather than trusting ownership claims in the request, it checks four conditions on GitHub:

- `refs/heads/marketplace` names `previous`, unless the head matches settled recovery.
- Commit `previous` holds a published release's bytes: its single-plugin fork catalog names a version `Vp` numerically below the reserved version under the allocator's comparison, tag `repack-v<Vp>`'s commit has the same tree as `previous`, and exactly one release exists for that tag, published (`draft: false`, `prerelease: false`) and titled `Impeccable <Vp>`.
- Hosted commit `target` has tree `T`.
- Active branch rules on `refs/heads/marketplace` include `deletion` and `non_fast_forward`.

The route verifies no ownership list, because it removes nothing. An unexpected commit is caught by comparing the branch with the recorded `previous`, which the operator takes from the release records and never from the branch. The tree check on `previous` shows only that its files are a published release's, not who made the commit.

The route makes two hosted writes, both through `gh api` inside the adapter's `mutate` wrapper: `POST git/commits` to create the advance commit with tree `T`, parents `[previous]`, and the snapshot's metadata, and `PATCH git/refs/heads/marketplace` to move the branch to the returned commit ID `A` with `force` sent explicitly as the JSON boolean `false`. Before each write, the route confirms the boundary and verifies the qualified published release and asset. Inside `mutate`, the adapter runs the executable check and `verifyTagProvider` before and after the write, and runs the evidence-freshness check just before it.

Readbacks are reads outside `mutate`, not writes. Between the two writes, the route reads commit `A` back and stops unless its tree is `T` and its parents are exactly `[previous]`, binding on tree and parent rather than comparing `A` with a locally computed commit ID. After the branch moves, three things are checked:

- The head reads back as the advance commit `A`.
- The hosted tree at `A` holds the request's `catalogBlob` and `pluginTree`, with the branch ref confirmed unchanged across that read.
- The release and asset verify again, along with the boundary, qualification, and tag.

The route then returns `outcome` `marketplace-verified` with `head` (`A`), `snapshot` (`target`), and `previous`.

The branch update is one atomic ref write, so `marketplace` names either `previous` or `A`, unless another writer moved it. Stopping before the first write leaves nothing on GitHub. Stopping between the commit write and the branch update, or when the branch update is refused, leaves at most one unreferenced commit holding the tagged snapshot's tree; no ref names it, and it needs no cleanup. An error after a write starts is an unknown outcome, settled by reading the hosted head and retrying with a new approved request whose pinned boundary carries `attemptSettled: true`. On recovery, a head other than `previous` is accepted only when it has tree `T`, sole parent `previous`, and `attemptSettled: true`; the route then repeats the hosted preconditions and post-move checks and writes nothing. A matching head without `attemptSettled: true` stops with `custody or prior attempt not settled`, and an absent branch or any other head stops with `marketplace conflict`.

## Credential and branch rules

No Git push credential is involved. The tag push remains the only Git push in a release and is unchanged; because it has already placed the snapshot commit and its tree on GitHub, the advance needs no push. Verification (`verifyTagProvider`) and both writes run the same `gh` executable in allow-listed environments holding no token variables, using the same keyring-authenticated `gh` account. The verified principal is therefore the principal that writes, avoiding the disabled design's risk of a Versionkeeping Git child process running under the host's Git configuration.

Rules against deletion (`deletion`) and force-push (`non_fast_forward`) never block a fast-forward, so branch protection applies without an exception. A ruleset on `refs/heads/marketplace` is active, read back on 2026-12-31, with exactly two rules: `deletion` and `non_fast_forward`. It must not gain `pull_request`, `update`, `required_status_checks`, or `required_signatures` rules, because each would block the direct update, and the advance commit is unsigned, as the snapshots are. Before writing, the route reads active rules on `refs/heads/marketplace` (GitHub omits disabled and evaluate-mode rulesets) and stops if either rule is missing.

With an empty bypass list, which the operator confirms before each advance, these rules stop deletion and forced updates. They do not stop an ordinary fast-forward by anyone else with write access. Against that, the route relies on two conditions that it does not check: the owner keeps other write credentials off this repository, and `REPACK_REFRESH_PUBLISH`, the switch for the refresh workflow's publish job, stays off until the owner has decided again whether a workflow's token may advance `marketplace`.

## Rejected alternatives

- **Force the branch to the new root with a lease (the disabled design).** Needs ownership verification of dropped commits, authorization of each removal, a Git push credential, and an exception to the no-force-push rule at each release. It also works only for clients that reset rather than pull.
- **Give the snapshot commit a parent.** Changes `commit` and [ADR 0003](0003-claude-desktop-local-route.md), and ties a candidate's commit ID to the previous release.
- **Create an advance commit with two parents (the old head and the snapshot).** Harmless, but the snapshot is already named by its immutable tag, and one parent keeps the branch history linear.

## Consequences

- From the second release on, the head of `marketplace` is not the tagged snapshot commit. Its tree is the snapshot's tree, and the tag still names the snapshot.
- Release records must keep the marketplace result's `head`, because the next release's request needs it as `previous`.

## Out of scope

- Moving `marketplace` backward or removing commits from it. A bad release is corrected by publishing a new, higher release.
- Any forced update or Git push of `marketplace`.
- Auditing branch history below `previous`.
- Calling this route from a workflow. #10 must not do so, because a workflow's token is a different principal from the keyring-authenticated `gh` account and requires its own decision.
- Changes to `commit` or the local Claude Desktop route ([ADR 0003](0003-claude-desktop-local-route.md)). Both remain unchanged.
- Proving how clients update across an advance. #11 covers the ChatGPT, Codex, and automatic account-delivery routes, not Claude Code. No ticket yet observes Claude Code following the branch across an advance.
