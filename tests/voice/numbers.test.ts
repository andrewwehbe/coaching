import { describe, expect, it } from 'vitest';

import { normalizeSpokenNumbers, readTypedNumber, unglueFor } from '../../src/lib/voice/numbers';

describe('unglueFor', () => {
  it('splits "for" that speech recognition glued into the weight', () => {
    expect(unglueFor('72.547, then seven, then 6.')).toBe('72.5 for 7, then seven, then 6.');
    expect(unglueFor('62.2548')).toBe('62.25 for 8');
    expect(unglueFor('80.75410')).toBe('80.75 for 10');
  });

  it('leaves real numbers alone', () => {
    expect(unglueFor('72.54')).toBe('72.54');
    expect(unglueFor('72.5 for 7')).toBe('72.5 for 7');
    expect(unglueFor('120 for 8')).toBe('120 for 8');
    expect(unglueFor('72.537')).toBe('72.537');
  });

  it('runs inside normalizeSpokenNumbers', () => {
    expect(normalizeSpokenNumbers('72.547 then 7')).toContain('72.5 for 7');
  });
});

describe('readTypedNumber', () => {
  it('reads every keystroke that is already a number', () => {
    expect(readTypedNumber('1')).toBe(1);
    expect(readTypedNumber('102.')).toBe(102);
    expect(readTypedNumber('102.5')).toBe(102.5);
    expect(readTypedNumber('72,5')).toBe(72.5);
    expect(readTypedNumber('-20')).toBe(-20);
  });

  it('rounds integer fields', () => {
    expect(readTypedNumber('7.6', true)).toBe(8);
  });

  it('an empty box clears the value; half-typed text keeps the last one', () => {
    expect(readTypedNumber('')).toBeNull();
    expect(readTypedNumber(' ')).toBeNull();
    expect(readTypedNumber('-')).toBeUndefined();
    expect(readTypedNumber('.')).toBeUndefined();
    expect(readTypedNumber('1.2.3')).toBeUndefined();
  });
});
