const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+from\.(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*))?$/;
export function validateReleaseIdentity(request, reservation, candidate, snapshot) {
  const version = reservation?.version, match = typeof version === 'string' && VERSION.exec(version);
  if (!match || match[0] !== version || match.slice(1).filter(Boolean).some(v => !Number.isSafeInteger(Number(v)))) throw Error('invalid reserved version');
  if (match[4] !== undefined && (match[1] !== match[4] || match[2] !== match[5] || Number(match[3]) <= Number(match[6]))) throw Error('invalid reserved provenance');
  if (reservation.schema !== 1 || !/^[a-f0-9]{64}$/.test(reservation.binding?.inputsSha256) || request.candidate !== request.reservation.sha256 || candidate?.reservationSha256 !== request.reservation.sha256 || candidate.version !== version || candidate.tag !== `repack-v${version}` || request.tag !== candidate.tag || candidate.archive?.name !== `impeccable-${version}.zip` || request.assetName !== candidate.archive.name || candidate.archive.sha256 !== request.assetSha256 || snapshot?.candidate !== request.candidate || snapshot?.commit !== request.commit || snapshot?.reservationSha256 !== request.reservation.sha256 || snapshot?.inputsSha256 !== reservation.binding.inputsSha256) throw Error('reservation and candidate identity mismatch');
  return version;
}

// A repack release is titled with its version alone; the repack-v prefix
// belongs to the tag and never appears in the title.
export function releaseTitle(tag) {
  if (typeof tag !== 'string' || !/^repack-v[0-9A-Za-z.+-]+$/.test(tag)) throw Error('invalid release tag');
  return `Impeccable ${tag.slice('repack-v'.length)}`;
}
