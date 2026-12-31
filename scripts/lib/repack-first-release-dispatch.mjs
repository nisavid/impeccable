import { createReleaseTag, gate3, publish, advanceMarketplace } from './repack-gate3.mjs';

// The acting seat verifies action-time approval before invoking this dispatcher.
// Despite its name, it dispatches the acts of every release, advances included.
export async function dispatchFirstRelease({ operation, request, bytes, adapter }) {
  if (!['tag', 'draft', 'publish', 'marketplace'].includes(operation)) throw Error('unsupported first-release operation');
  if (operation === 'tag') return createReleaseTag(adapter, request);
  if (operation === 'draft') return gate3(adapter, request, bytes, { createTag: false });
  if (operation === 'publish') return publish(adapter, request, bytes);
  return advanceMarketplace(adapter, request, bytes, request.previous, request.target);
}
