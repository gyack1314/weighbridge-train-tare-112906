// Domain error types and stable conflict/error codes for the weighbridge service.

export const ErrorCode = Object.freeze({
  BAD_INPUT: 'BAD_INPUT',
  UNKNOWN_PART: 'UNKNOWN_PART',
  UNKNOWN_RIG: 'UNKNOWN_RIG',
  UNKNOWN_ORDER: 'UNKNOWN_ORDER',
  UNKNOWN_JOB: 'UNKNOWN_JOB',
  UNKNOWN_STATION: 'UNKNOWN_STATION',
  DUPLICATE_PART: 'DUPLICATE_PART',
  INVALID_SIGNATURE: 'INVALID_SIGNATURE',
  SIGNATURE_MISMATCH: 'SIGNATURE_MISMATCH',
  WEIGHT_MISMATCH: 'WEIGHT_MISMATCH',
  MISSING_GROUP: 'MISSING_GROUP',
  COUPLING_CHANGED: 'COUPLING_CHANGED',
  OVER_GROSS: 'OVER_GROSS',
  CREDENTIAL_CONFLICT: 'CREDENTIAL_CONFLICT',
  CREDENTIAL_NOT_APPLICABLE: 'CREDENTIAL_NOT_APPLICABLE',
  TARE_UNKNOWN: 'TARE_UNKNOWN',
  ORDER_NOT_COMPLETE: 'ORDER_NOT_COMPLETE',
  RELEASE_NOT_SUPPORTED: 'RELEASE_NOT_SUPPORTED',
  NO_STATION_CAPACITY: 'NO_STATION_CAPACITY',
  PART_DEPARTED: 'PART_DEPARTED',
  CANNOT_BACKFILL_OLD_READING: 'CANNOT_BACKFILL_OLD_READING',
  JOB_NOT_EXECUTABLE: 'JOB_NOT_EXECUTABLE',
  INVALID_ACTION: 'INVALID_ACTION',
});

export class DomainError extends Error {
  /**
   * @param {string} code stable machine-readable code from ErrorCode
   * @param {string} message human-readable (Chinese) message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return { code: this.code, message: this.message, details: this.details };
  }
}

export function fail(code, message, details) {
  throw new DomainError(code, message, details);
}
