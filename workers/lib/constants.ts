// Time constants (milliseconds)
export const MS_PER_SECOND = 1000;
export const SECONDS_PER_MINUTE = 60;
export const MS_PER_MINUTE = SECONDS_PER_MINUTE * MS_PER_SECOND;
export const MS_PER_DAY = 24 * 60 * MS_PER_MINUTE;

// Workers KV rejects a put with an `expirationTtl` below 60 seconds; clamp TTLs to this floor.
export const MIN_KV_TTL_SECONDS = 60;
