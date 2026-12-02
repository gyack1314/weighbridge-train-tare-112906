import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  canonicalSignature,
  directionSign,
  matchRole,
  observedSignature,
  reverseSignature,
  signaturesEqual,
  signatureKey,
} from '../src/signatures.mjs';

test('方向归一：反向观察的签名被反转回正向签名', () => {
  assert.deepEqual(canonicalSignature({ axles: [2, 3], direction: '+' }), [2, 3]);
  assert.deepEqual(canonicalSignature({ axles: [3, 2], direction: '-' }), [2, 3]);
  assert.equal(directionSign('-'), -1);
  assert.equal(directionSign('+'), 1);
  assert.equal(directionSign(1), 1);
  assert.equal(directionSign(-1), -1);
});

test('observedSignature 是 canonicalSignature 的逆过程', () => {
  assert.deepEqual(observedSignature([2, 3], '+'), [2, 3]);
  assert.deepEqual(observedSignature([2, 3], '-'), [3, 2]);
  assert.deepEqual(observedSignature([4], '-'), [4]);
  assert.deepEqual(reverseSignature([1, 2, 3]), [3, 2, 1]);
  // 不修改原数组
  const sig = [2, 3];
  reverseSignature(sig);
  assert.deepEqual(sig, [2, 3]);
});

test('按签名目录匹配轴组角色，单元素签名方向不变', () => {
  const catalog = { front: [2, 3], rear: [4] };
  assert.deepEqual(matchRole([2, 3], catalog), { role: 'front', signature: [2, 3] });
  assert.deepEqual(matchRole([4], catalog), { role: 'rear', signature: [4] });
  assert.equal(matchRole([9, 9], catalog), null);
  assert.equal(signatureKey([2, 3]), '2,3');
  assert.ok(signaturesEqual([2, 3], [2, 3]));
  assert.ok(!signaturesEqual([2, 3], [3, 2]));
  assert.ok(!signaturesEqual([2], [2, 0]));
});

test('无法识别的方向抛出明确错误', () => {
  assert.throws(() => directionSign('sideways'), /无法识别/);
  assert.throws(() => canonicalSignature({ axles: [], direction: '+' }), /轴距签名/);
});
