# Issue tracker: GitHub and Linear

Create issues, specs, and Wayfinder maps in GitHub Issues for
`nisavid/impeccable`. Verify each linked Linear counterpart in workspace
`nisavid`, team `IDV`, then manage the work in Linear where its controls
support the operation. Use the GitHub CLI, APIs, or connectors for targeted
GitHub operations.

## Create and verify

1. Read the relevant records and operator-owned checklists. Confirm the
   repository/team mapping and current tool capabilities; resolve team
   identity before querying team-scoped labels or issues.
2. Create the GitHub issue under the active task's authority. Use the
   integration to create its linked Linear counterpart. Record both links
   after verifying the pair.
3. If the counterpart is missing, investigate the mapping and delivery while
   preserving the GitHub issue. Do not create a second, independent Linear
   issue to bypass missing synchronization.

Use GitHub-to-Linear issue creation with two-way synchronization of updates
and issue labels. Verify relevant label definitions separately; issue-label
synchronization does not establish definition propagation. Verify the
affected records after changes; selecting this mode does not prove that a
particular change propagated. Preserve unverified results as unknown.

## Updates, relations, and privacy

Use Linear for supported ongoing changes. Use targeted GitHub operations for
native parent/sub-issue and blocking relations, or public updates, that the
integration does not carry. Verify both representations and reconcile missing
relations through supported controls before relying on the graph.

Treat every property or thread synchronized to GitHub as public, including
titles, descriptions, state, priority, labels, assignees, sub-issue relations,
and identified synchronized comment threads. Keep private Linear comments
outside those threads, and check a comment's destination before posting.
Never put private context into synced fields or comments.

Set statuses as [Linear statuses](#linear-statuses) says, and use the labels
in `triage-labels.md`.
Check actual propagation after a state or label change, including changes to
label definitions. A successful write to one service does not establish the
other service's state.

## Linear statuses

The status says what is true now. Set it from the facts, not from what the
plan was.

The first row that fits decides.

| What is true | Status |
| --- | --- |
| It is finished | Done |
| It won't be done | Canceled |
| It is a map (labeled `wayfinder:map`) and has child issues | In Progress while a child is In Progress or In Review, otherwise Backlog |
| It is on hold | Backlog, with a note |
| The pull request whose merge will finish it is open and ready for review, not a draft | In Review, until the merge |
| Somebody has it and is working on it, or is waiting briefly to go on | In Progress |
| Nobody has assessed it yet | Triage |
| It can't start or go on | Backlog, with a note if it was started |
| Anything else: it can be started | Todo |

**Where to set it.** Set the status in Linear on the issue that is synced with
exactly this issue's URL (`syncedWith` in Linear's tools). A plain link to the
issue doesn't count. Without access to Linear, leave the status as it is and
report the change that is due.

**Linear also moves issues by itself** when a linked pull request changes.
Opening a draft, for example, can move an issue back to Todo. This happens a
few seconds later. So after you open, convert, mark ready, merge, or close a
pull request, wait a minute, read the issue's status, and set it again from
the table.

**Assessing an issue takes it out of Triage.** When you label an issue as
ready, set its status from the table in the same step. An issue waiting for
information goes to Backlog.

**Close an issue labeled `wontfix` as not planned,** and then check that it
reads Canceled. If it reads Done, set it to Canceled.

**When your work has to wait,** write a comment that says what it waits for.
If another issue blocks it, set the blocking link. If you can go on with
another part, or the wait is short and you will go on yourself, keep the
issue. Put it down if the work has stood still or will stand still for more
than seven days, or if you won't go on and nobody takes it over from you. To
put it down, say in the comment what is done, where it is, and what has to
happen before the work goes on. Take your name off it. Then set the status
from the table again. That is usually Backlog, but a ready pull request whose
merge will finish the issue keeps it In Review, and a map follows its own row.

**A hold always puts the issue down,** with its note. If you put the issue
down and its ready pull request is waiting for anything other than a review or
the merge, give the issue a hold, or turn the pull request back to draft.

**When the last blocker is gone,** read the comment about the wait, and then
set the status from the table. Don't count on an issue to move by itself.

**Read it back.** After each change, read the issue in both GitHub and Linear.

**Hold notes.** A hold note gives the date, the owner, the reason, and what
ends the hold. Write it before moving the issue to Backlog. A map on hold
still gets its hold note, and its status follows the map row.

**Assessed issues.** An issue with a recorded intake counts as assessed even
without a label. An issue with a `wayfinder:` label other than `wayfinder:map`
counts as assessed, unless it is labeled `needs-triage`.

[Provingkit's tracker
page](https://github.com/nisavid/provingkit/blob/main/docs/agents/issue-tracker.md)
explains these status rules. Where the two pages differ, this repository's
page decides. Its claim lines and leases apply only in a repository whose own
tracker page carries them.

## Pass issue text through a file

Write every title, body, and comment with your file tool, each to a new file
at a path you choose in a folder of your own (`mktemp -d` makes one). Give the
command only that path, never the text itself, and keep double quotes around
`$(cat <file>)`. Write out the file's full path, in quotes if it has a space,
and check that the file exists before you run the command. With `gh api`, pass
a text field only as `-F <field>=@<file>`. This rule covers issues and pull
requests, including `gh` commands without an example below.

Name this repository in every command for its issues and pull requests: add
`-R nisavid/impeccable` to `gh issue` and `gh pr` commands, and write
`repos/nisavid/impeccable/...` with `gh api`, not `repos/{owner}/{repo}/...`.
Without it, `gh` can pick upstream's repository.

- **Create an issue:**
  `gh issue create -R nisavid/impeccable --title "$(cat <title-file>)" --body-file <body-file>`
- **Comment on an issue:**
  `gh issue comment <number> -R nisavid/impeccable --body-file <file>`
- **Close an issue:** post the explanation with
  `gh issue comment <number> -R nisavid/impeccable --body-file <file>`, then
  run `gh issue close <number> -R nisavid/impeccable`, or
  `gh issue close <number> -R nisavid/impeccable --reason "not planned"` to
  close as not planned. On an already-closed issue, `gh issue close --comment`
  drops the comment and still exits 0.
- **Resolve a Wayfinder ticket:** follow **Resolve** under
  [Wayfinding operations](#wayfinding-operations). Post the answer with
  `gh issue comment <number> -R nisavid/impeccable --body-file <answer-file>`,
  then append a context pointer (gist and link) to the map's Decisions so far
  and verify it, then run `gh issue close <number> -R nisavid/impeccable`.

## Pull requests as a triage surface

**PRs as a request surface: no.**

An explicitly selected PR remains subject to the installed `triage` skill's
verification boundary before checkout, dependency setup, or execution.

## Wayfinding operations

Maps and their decision tickets carry only Wayfinder labels, never triage
labels.

- **Map:** one issue labelled `wayfinder:map`, with Destination, Notes,
  Decisions so far, Not yet specified, and Out of scope sections. Keep its
  children in map order.
- **Children:** link each child as a native sub-issue of the map. Give it one
  Wayfinder type label: `wayfinder:research`, `wayfinder:prototype`,
  `wayfinder:grilling`, or `wayfinder:task`.
- **Blockers:** record dependencies as native blocking relations. Verify the
  corresponding GitHub and Linear relations; a closed blocker does not keep
  a child blocked.
- **Frontier:** read the complete ordered child list, assignments, and blocker
  states. Select the first open, unassigned child with no open blocker.
- **Claim:** assign the driving developer before work, then reread the claim
  and blockers. Assignment is an advisory claim. If another claimant appears,
  treat the child as taken and select again.
- **Resolve:** post the answer as a public resolution comment on the child,
  add its answer-and-link pointer to the map's Decisions so far, and reread to
  verify the pointer before closing the child. Read the current map body before
  editing it, preserve unrelated changes, and recognize an existing child
  pointer when retrying.
