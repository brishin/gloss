import { describe, expect, it } from 'vitest';
import { GlossHttpError } from './client.ts';

describe('GlossHttpError.reason', () => {
  it("is the backend's { error } words, else the body", () => {
    expect(new GlossHttpError(502, '{"error":"Pull request is not mergeable"}').reason).toBe(
      'Pull request is not mergeable',
    );
    expect(new GlossHttpError(502, '{"issues":[]}').reason).toBe('{"issues":[]}');
    expect(new GlossHttpError(500, 'Internal Server Error').reason).toBe('Internal Server Error');
  });
});
