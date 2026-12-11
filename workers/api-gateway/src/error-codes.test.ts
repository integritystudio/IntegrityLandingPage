import { describe, it, expect } from 'vitest';
import { GATEWAY_ERROR_CODE } from './error-codes';

describe('GATEWAY_ERROR_CODE', () => {
  const values = Object.values(GATEWAY_ERROR_CODE);

  it('gives no two refusals the same code', () => {
    const seen = new Map<string, string[]>();
    for (const [name, code] of Object.entries(GATEWAY_ERROR_CODE)) {
      seen.set(code, [...(seen.get(code) ?? []), name]);
    }
    expect([...seen].filter(([, names]) => names.length > 1)).toEqual([]);
  });

  it('spells every code in lowercase snake_case with the gateway_ prefix', () => {
    expect(values.filter((code) => !/^gateway_[a-z0-9]+(_[a-z0-9]+)*$/.test(code))).toEqual([]);
  });
});
