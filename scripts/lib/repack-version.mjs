const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const REPACK_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+from\.(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*))?$/;

// An unparseable value can be a private service-assigned version, so an error
// message carries at most its first 24 characters. This bounds length only: a
// shorter value still appears whole.
const SHOWN_VERSION_LENGTH = 24;
function shown(version) {
  const text = String(version);
  return text.length > SHOWN_VERSION_LENGTH ? `${text.slice(0, SHOWN_VERSION_LENGTH)}...` : text;
}

function numeric(version, pattern = VERSION) {
  const match = typeof version === 'string' && version.match(pattern);
  if (!match || match[0] !== version) throw new Error(`Invalid stable version: ${shown(version)}`);
  const parts = match.slice(1).filter(value => value !== undefined).map(Number);
  if (parts.some(value => !Number.isSafeInteger(value))) throw new Error('Version exceeds safe integer range.');
  if (parts.length === 6 && (parts[0] !== parts[3] || parts[1] !== parts[4] || parts[2] <= parts[5])) throw new Error('Invalid upstream provenance in exposed version.');
  return parts.slice(0, 3);
}

// The [major, minor, patch] of a canonical MAJOR.MINOR.PATCH version within the
// safe integer range. Throws for anything else.
export const parseStableVersion = version => numeric(version);

function compare(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return Math.sign(a[i] - b[i]);
  return 0;
}

// The allocator's order over reserved versions: the number alone decides.
export function compareReservedVersions(a, b) {
  return compare(numeric(a, REPACK_VERSION), numeric(b, REPACK_VERSION));
}

export function requireExposureInventory(inventory) {
  if (inventory?.complete !== true || !Array.isArray(inventory.records)) throw new Error('A complete exposure inventory is required.');
}

export function allocateVersion(upstream, inventory, { advance = false } = {}) {
  if (typeof advance !== 'boolean') throw new Error('Advance must be true, false, or absent.');
  const base = numeric(upstream);
  requireExposureInventory(inventory);
  const identities = new Map();
  for (const record of inventory.records) {
    const known = identities.get(record.version) ?? {};
    for (const key of ['archiveSha256', 'inputsSha256', 'reservationSha256']) {
      if (record[key] !== undefined) {
        if (typeof record[key] !== 'string' || !/^[0-9a-f]{64}$/.test(record[key])) throw new Error('Invalid exposed identity digest.');
        if (known[key] && known[key] !== record[key]) throw new Error(`Conflicting exposed version identity: ${shown(record.version)}`);
        known[key] = record[key];
      }
    }
    identities.set(record.version, known);
  }
  const exposed = inventory.records.map(record => numeric(record.version, REPACK_VERSION));
  if (exposed.some(v => compare(v.slice(0, 2), base.slice(0, 2)) > 0)) throw new Error('Upstream is on an older release line; allocation requires a decision.');
  if (!advance && exposed.every(v => compare(base, v) > 0)) return upstream;
  let highest = base[2];
  for (const [major, minor, exposedPatch] of exposed) {
    if (major === base[0] && minor === base[1] && exposedPatch > highest) highest = exposedPatch;
  }
  const patch = highest + 1;
  if (!Number.isSafeInteger(patch)) throw new Error('Version exceeds safe integer range.');
  return `${base[0]}.${base[1]}.${patch}+from.${upstream}`;
}

// Compares every exposure row with the reserved version. A row at the reserved
// number is this release's own earlier act only when it is spelled the same,
// carries this reservation's digest, and carries no other archive or inputs
// digest; anything else at or above the reserved number stops the release.
export function validateExposureRows(rows, { version, reservationSha256, archiveSha256, inputsSha256 }) {
  if (!Array.isArray(rows)) throw new Error('Exposure rows must be an array.');
  const reserved = numeric(version, REPACK_VERSION);
  for (const row of rows) {
    const exposed = numeric(row?.version, REPACK_VERSION);
    for (const key of ['archiveSha256', 'inputsSha256', 'reservationSha256']) {
      if (row[key] !== undefined && (typeof row[key] !== 'string' || !/^[0-9a-f]{64}$/.test(row[key]))) throw new Error('Invalid exposed identity digest.');
    }
    const order = compare(exposed, reserved);
    if (order > 0) throw new Error(`Exposed version is above the reserved version: ${row.version}`);
    if (order === 0 && (row.version !== version || row.reservationSha256 === undefined || row.reservationSha256 !== reservationSha256
      || (row.archiveSha256 !== undefined && row.archiveSha256 !== archiveSha256)
      || (row.inputsSha256 !== undefined && row.inputsSha256 !== inputsSha256))) {
      throw new Error(`Conflicting exposure at the reserved version: ${row.version}`);
    }
  }
}

export function selectRelease(listing) {
  if (listing?.complete !== true || !Array.isArray(listing.releases)) throw new Error('A complete release enumeration is required.');
  const releases = [];
  for (const release of listing.releases) {
    if (release?.draft === true || release?.prerelease === true) continue;
    const tag = release?.tag_name;
    if (typeof tag !== 'string' || !tag.trim()) throw new Error('Cannot classify upstream release without a tag name.');
    if (!tag.startsWith('skill-v')) continue;
    const version = tag.slice(7);
    const match = version.match(VERSION);
    if (!match || match[0] !== version) continue;
    if (release.draft !== false || release.prerelease !== false) {
      throw new Error(`Cannot determine eligibility for upstream release: ${tag}`);
    }
    releases.push({ release, parts: numeric(version) });
  }
  releases.sort((a, b) => compare(b.parts, a.parts));
  if (!releases.length) throw new Error('No stable skill release found.');
  if (releases.length > 1 && compare(releases[0].parts, releases[1].parts) === 0) throw new Error('Duplicate upstream release identity.');
  return releases[0].release;
}
