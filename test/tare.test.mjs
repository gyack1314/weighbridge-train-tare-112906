import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CredentialBook,
  evaluateSwapReuse,
  exactInterval,
  sumIntervals,
  subtractInterval,
  serializeTare,
} from '../src/tare.mjs';
import { DomainError, ErrorCode } from '../src/errors.mjs';

test('两个独立车件皮重凭证可合成车组皮重', () => {
  const book = new CredentialBook();
  book.add({ scope: 'part', partId: 'T', value: 2 });
  book.add({ scope: 'part', partId: 'P', value: 3 });
  const tare = book.resolve('T', 'P');
  assert.equal(tare.mode, 'components-exact');
  assert.equal(tare.exact, 5);
  assert.deepEqual(tare.interval, { lo: 5, hi: 5 });
  assert.deepEqual(tare.missing, []);
  assert.equal(tare.plateTareReusableAcrossTractors, true);
});

test('组合凭证只对实际空载的 T+P 生效，换板后被拒绝', () => {
  const book = new CredentialBook();
  book.add({ scope: 'combination', tractorId: 'T', plateId: 'P', value: 8 });
  book.add({ scope: 'part', partId: 'T', value: 2 });
  book.add({ scope: 'part', partId: 'Q', value: 4 });

  const old = book.resolve('T', 'P');
  assert.equal(old.mode, 'combination-exact');
  assert.equal(old.exact, 8);

  const swapped = book.resolve('T', 'Q');
  assert.equal(swapped.mode, 'components-exact');
  assert.equal(swapped.exact, 6); // T 2 + Q 4
  assert.ok(swapped.rejected.some(r => r.subject === 'T+P' && /不能用于 T\+Q/.test(r.message)));
});

test('只换牵引头时，车板单独凭证可复用；新车头不明则给总体范围', () => {
  const book = new CredentialBook();
  book.add({ scope: 'part', partId: 'P', value: 3 }); // PB 单独皮重凭据
  // HT-2 没有任何凭证
  const tare = book.resolve('HT-2', 'P');
  assert.equal(tare.mode, 'components-range');
  assert.equal(tare.exact, null);
  assert.deepEqual(tare.interval, { lo: 3, hi: null });
  assert.deepEqual(tare.missing, ['HT-2']);
  assert.equal(tare.standalone.plate, true);
  assert.equal(tare.plateTareReusableAcrossTractors, true);

  const reuse = evaluateSwapReuse(book, {
    from: { tractorId: 'HT-1', plateId: 'P' },
    to: { tractorId: 'HT-2', plateId: 'P' },
  });
  const plateCarry = reuse.carried.find(c => c.kind === 'plate-part-tare');
  assert.equal(plateCarry.reusable, true);
  assert.equal(plateCarry.basis, 'standalone-plate-credential');
});

test('范围皮重与净重量区间算术正确', () => {
  const summed = sumIntervals([exactInterval(4), { lo: 4, hi: 6 }]);
  assert.deepEqual(summed, { lo: 8, hi: 10 });
  const net = subtractInterval(22, summed);
  assert.deepEqual(net, { lo: 12, hi: 14 });
  const unknown = sumIntervals([exactInterval(2), { lo: 0, hi: null }]);
  assert.deepEqual(unknown, { lo: 2, hi: null });
  const netUnknown = subtractInterval(11, unknown);
  assert.deepEqual(netUnknown, { lo: null, hi: 9 });
});

test('冲突的同一主体精确皮重凭证被拒绝', () => {
  const book = new CredentialBook();
  book.add({ scope: 'part', partId: 'Q', value: 4 });
  assert.throws(
    () => book.add({ scope: 'part', partId: 'Q', value: 5 }),
    (error) => error instanceof DomainError && error.code === ErrorCode.CREDENTIAL_CONFLICT,
  );
});

test('凭证参数校验', () => {
  const book = new CredentialBook();
  assert.throws(() => book.add({ scope: 'part', partId: 'X' }), /缺少重量/);
  assert.throws(() => book.add({ scope: 'combination', tractorId: 'T', value: 5 }), /plateId/);
  assert.throws(() => exactInterval(-1), /皮重/);
  const serialized = serializeTare(book.resolve('T', 'P'));
  assert.equal(serialized.interval.min, 0);
  assert.equal(serialized.interval.max, null);
});
