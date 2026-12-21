import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';

describe('app scaffold', () => {
  it('exports createApp', () => {
    expect(typeof createApp).toBe('function');
  });
});
