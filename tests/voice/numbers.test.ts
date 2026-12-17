import { describe, expect, it } from 'vitest';

import { normalizeSpokenNumbers, unglueFor } from '../../src/lib/voice/numbers';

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
