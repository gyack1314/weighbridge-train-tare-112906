// Axle-spacing signature handling.
//
// A short weighbridge sees one wheel group per crossing.  Each wheel group has
// a spacing signature: the ordered gaps between its axles as seen from the
// positive travel direction.  Crossing in the opposite direction reverses the
// observed gap list (README: "倒向把签名反过来").

/**
 * Normalize a direction token to +1 / -1.
 * @param {string|number} direction
 * @returns {1|-1}
 */
export function directionSign(direction) {
  if (direction === '-' || direction === -1 || direction === '−' || direction === 'negative') {
    return -1;
  }
  if (direction === '+' || direction === 1 || direction === 'positive' || direction == null) {
    return 1;
  }
  throw new TypeError('无法识别的过秤方向：' + String(direction));
}

/** Reverse a spacing signature without mutating the input. */
export function reverseSignature(signature) {
  return Array.from(signature).reverse();
}

/** Stable string key for a signature, e.g. [2,3] -> "2,3". */
export function signatureKey(signature) {
  return signature.map(Number).join(',');
}

/**
 * Return the canonical (positive-direction) signature for an observed report.
 * A negative-direction observation is the reversed canonical signature.
 * @param {{axles:number[], direction:string|number}} reading
 * @returns {number[]}
 */
export function canonicalSignature(reading) {
  const axles = Array.isArray(reading.axles) ? reading.axles : reading.signature;
  if (!Array.isArray(axles) || axles.length === 0) {
    throw new TypeError('读数缺少轴距签名 axles');
  }
  const sig = axles.map(Number);
  return directionSign(reading.direction) === -1 ? reverseSignature(sig) : sig;
}

/**
 * Build a lookup from canonical signature key -> role name.
 * @param {Record<string, number[]>} catalog e.g. { front: [2,3], rear: [4] }
 * @returns {Map<string, string>}
 */
export function buildRoleIndex(catalog) {
  const index = new Map();
  for (const [role, signature] of Object.entries(catalog ?? {})) {
    index.set(signatureKey(signature), role);
  }
  return index;
}

/**
 * Match a canonical signature against the group catalog.
 * @returns {{role:string, signature:number[]}|null}
 */
export function matchRole(canonical, catalogOrIndex) {
  const index = catalogOrIndex instanceof Map ? catalogOrIndex : buildRoleIndex(catalogOrIndex);
  const role = index.get(signatureKey(canonical));
  return role ? { role, signature: Array.from(canonical) } : null;
}

/**
 * The observed signature the scale should report for a group crossing in a
 * given direction.  Used by the synthetic sensor / simulator.
 */
export function observedSignature(canonical, direction) {
  return directionSign(direction) === -1 ? reverseSignature(canonical) : Array.from(canonical);
}

/** Numeric equality with a small tolerance (synthetic data is exact). */
export function weightsEqual(a, b, epsilon = 1e-9) {
  return Math.abs(Number(a) - Number(b)) <= epsilon;
}

/**
 * Whether two signatures describe the same axle group shape.  Exact by
 * default; the tolerance only covers floating point noise on gap values.
 */
export function signaturesEqual(a, b, epsilon = 1e-9) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((value, i) => Math.abs(Number(value) - Number(b[i])) <= epsilon);
}
