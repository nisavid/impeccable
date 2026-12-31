# Impeccable repack

This fork distributes upstream Impeccable skill releases through portable plugin archives, a remote marketplace, and a local Claude Desktop delivery.

## Language

**Upstream release**:
A published stable release of the original Impeccable skill. CLI and browser-extension releases are separate products.

**Upstream baseline**:
The exact upstream release incorporated into a repack, identified by its release tag, source commit, and consumed assets.

**Repack**:
The upstream plugin payload with the distribution wrapper, attribution, and provenance needed by the selected consumers. Its upstream skill content and embedded version remain unchanged.

**Repack release**:
A published version of the repack, distinct from its upstream baseline. A packaging correction is a new repack release even when the upstream baseline stays the same.

**Qualified marketplace snapshot**:
The catalog and plugin payload that have passed the selected publication checks. Availability of this snapshot does not establish that a consumer has synchronized or loaded it.

**Delivery record**:
The exposure-inventory entry for one private delivery of a candidate. It carries the full allocated `version` and the reservation's digest as `reservationSha256`. It may carry the reservation's `inputsSha256`. It carries `archiveSha256` only when the delivered bytes are the portable archive.

**Delivery owner**:
The party responsible for a private account delivery. The upload goes through the delivery owner's route, and before the transfer the delivery owner establishes who can receive or use the archive.

**Upload receipt**:
The service's record of a private account delivery's upload. It keeps any revision identifier that only the service uses. It is separate from the delivery record, which takes the service's exact version readback.
