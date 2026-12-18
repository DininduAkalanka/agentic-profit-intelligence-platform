import { expect, it } from 'vitest';
import { PriceCache } from '../src/invoices/price-cache.js';

it('keeps a page only until it expires, and drops the least recently used first', () => {
  let now = 0;
  const cache = new PriceCache<string>(2, 1000, () => now);
  cache.set('a', 'page a');
  cache.set('b', 'page b');
  expect(cache.get('a')).toBe('page a');
  cache.set('c', 'page c');
  // b was used least recently, so it made room for c.
  expect(cache.get('b')).toBeUndefined();
  expect([cache.get('a'), cache.get('c'), cache.size]).toEqual(['page a', 'page c', 2]);
  now = 1001;
  expect(cache.get('a')).toBeUndefined();
  expect(cache.size).toBe(1);
  cache.set('c', 'page c again');
  expect(cache.get('c')).toBe('page c again');
});
