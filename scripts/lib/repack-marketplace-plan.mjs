const oid = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

// This constructs a request only. The operator establishes ownership and each
// removal authorization separately; the planner verifies the repository state.
export function marketplacePlanRequest({ remote, snapshot, taskOwned, removals = [] }) {
  if (typeof remote !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote)) throw Error('invalid remote');
  if (!oid(snapshot)) throw Error('invalid snapshot');
  if (!Array.isArray(taskOwned) || !taskOwned.includes(snapshot) || taskOwned.some(x => !oid(x)) || new Set(taskOwned).size !== taskOwned.length) throw Error('invalid task ownership');
  if (!Array.isArray(removals) || removals.some(x => !oid(x)) || new Set(removals).size !== removals.length) throw Error('invalid removal authorization');
  return { schema_version: 2, start_head: snapshot, source_sha: snapshot, task_owned_commits: [...taskOwned], adopted_commits: [], removal_authorized_commits: [...removals], explicit_destination: { remote, ref: 'refs/heads/marketplace' }, default_branch_policy: null, allow_create: false, creation_base_ref: null };
}
