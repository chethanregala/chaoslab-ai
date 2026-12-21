import assert from 'node:assert/strict';
import { payable } from '../examples/checkout/price.ts';

assert.equal(payable(100, 0), 100);
assert.equal(payable(125, 25), 100);
assert.equal(payable(100, 100), 0);
assert.equal(payable(0, 0), 0);
