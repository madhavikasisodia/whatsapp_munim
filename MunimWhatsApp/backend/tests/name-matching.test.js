import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeName, similarity } from '../src/utils/normalizeName.js';
import { classifyMatches } from '../src/utils/nameMatching.js';

test('normalizes names consistently', () => {
  assert.equal(normalizeName('  Námàn   Sharma '), 'naman sharma');
});

test('scores exact, close, and unrelated names within the unit interval', () => {
  assert.equal(similarity('Naman', 'Naman'), 1);
  const close = similarity('Naman', 'Namanh');
  assert.ok(close > 0.7 && close < 1);
  assert.ok(similarity('Naman', 'Rakesh') >= 0 && similarity('Naman', 'Rakesh') <= 1);
});

test('classifies exact, fuzzy, ambiguous, and missing candidates', () => {
  assert.equal(classifyMatches([{ name: 'Naman', score: 1 }]).match_type, 'exact_match');
  assert.equal(classifyMatches([{ name: 'Naman', score: 0.8 }]).match_type, 'fuzzy_match');
  assert.equal(classifyMatches([
    { name: 'Naman', score: 0.9 },
    { name: 'Namanh', score: 0.8 }
  ]).match_type, 'multiple_matches');
  assert.equal(classifyMatches([]).match_type, 'not_found');
});
