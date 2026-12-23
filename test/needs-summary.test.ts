import { describe, expect, it } from 'vitest';

import { type Needs, needsSummary } from '../src';
import samples from './samples/needs-summary.json';

// EmartCRM-Core tests its `NeedsSummary` with a copy of the same file.
describe("one line of a client's needs", () => {
  it.each(samples)('$text', ({ text, ...needs }) => {
    expect(needsSummary(needs as unknown as Needs)).toBe(text);
  });

  it('is empty without needs', () => expect(needsSummary(undefined)).toBeNull());
});
