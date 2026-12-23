import assert from 'node:assert/strict';
import { test } from 'node:test';
import { payable } from '../examples/checkout/price.ts';

test('no discount preserves the total', () => {
  assert.equal(payable(100, 0), 100);
});

test('partial discount reduces the total', () => {
  assert.equal(payable(125, 25), 100);
});

test('full discount leaves zero payable', () => {
  assert.equal(payable(100, 100), 0);
});

test('empty checkout costs zero', () => {
  assert.equal(payable(0, 0), 0);
});
