import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpProvider } from '../src/providers-http.mjs';

test('adding a model to a connection preserves its explicit owner ceiling', () => {
  const source = new HttpProvider({ id: 'fixture-source', model: 'gpt-6', baseUrl: 'https://example.test/v1',
    maxOutputTokens: 2048, maxOutputTokensCeiling: 4096 });
  const clone = source.cloneWithModel({ id: 'fixture-clone', model: 'gpt-6' });
  assert.equal(clone.maxOutputTokensCeiling, 4096);
  assert.ok(clone.maxOutputTokens <= 4096);
  assert.ok(clone.modelMetadata.maxOutput <= 4096);
  assert.equal(clone.capabilities.outputTokens.max, 4096);
});

test('a connection with no explicit ceiling can adopt the added model default', () => {
  const source = new HttpProvider({ id: 'fixture-source', model: 'gpt-6', baseUrl: 'https://example.test/v1', maxOutputTokens: 2048 });
  const clone = source.cloneWithModel({ id: 'fixture-clone', model: 'gpt-6' });
  assert.ok(clone.maxOutputTokensCeiling > 4096);
  assert.ok(clone.maxOutputTokens <= clone.maxOutputTokensCeiling);
});
