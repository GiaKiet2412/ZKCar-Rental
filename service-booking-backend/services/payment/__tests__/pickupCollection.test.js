import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCollectionInput, CollectionError } from '../pickupCollection.js';

// Không cần database: kiểm tra dữ liệu admin gửi lên khi ghi nhận thu tiền.
const valid = { method: 'cash', idempotencyKey: 'form-abc12345', expectedAmount: 4500000, note: '  Khách trả tiền mặt  ' };
const rejects = (input, code) => assert.throws(() => parseCollectionInput(input), (error) => (
  error instanceof CollectionError && error.status === 400 && error.code === code
));

test('dữ liệu hợp lệ được chấp nhận và ghi chú được cắt khoảng trắng', () => {
  assert.deepEqual(parseCollectionInput(valid), {
    method: 'cash', idempotencyKey: 'form-abc12345', expectedAmount: 4500000, note: 'Khách trả tiền mặt'
  });
  assert.equal(parseCollectionInput({ ...valid, method: 'transfer', note: undefined }).note, undefined);
});

test('chỉ nhận tiền mặt hoặc chuyển khoản (không có cổng online)', () => {
  rejects({ ...valid, method: 'vnpay' }, 'invalid_method');
  rejects({ ...valid, method: undefined }, 'invalid_method');
});

test('mã chống gửi trùng bắt buộc, đủ dài và chỉ gồm ký tự an toàn', () => {
  rejects({ ...valid, idempotencyKey: undefined }, 'invalid_idempotency_key');
  rejects({ ...valid, idempotencyKey: 'short' }, 'invalid_idempotency_key');
  rejects({ ...valid, idempotencyKey: 'has space in it' }, 'invalid_idempotency_key');
  rejects({ ...valid, idempotencyKey: 'a:b/c-12345678' }, 'invalid_idempotency_key');
  rejects({ ...valid, idempotencyKey: 'x'.repeat(101) }, 'invalid_idempotency_key');
});

test('số tiền xác nhận bắt buộc, là số nguyên dương', () => {
  rejects({ ...valid, expectedAmount: undefined }, 'invalid_expected_amount');
  rejects({ ...valid, expectedAmount: 0 }, 'invalid_expected_amount');
  rejects({ ...valid, expectedAmount: -5 }, 'invalid_expected_amount');
  rejects({ ...valid, expectedAmount: 1000.5 }, 'invalid_expected_amount');
  rejects({ ...valid, expectedAmount: '4500000' }, 'invalid_expected_amount');
});

test('ghi chú tối đa 500 ký tự', () => {
  rejects({ ...valid, note: 'x'.repeat(501) }, 'invalid_note');
  rejects({ ...valid, note: 123 }, 'invalid_note');
  assert.equal(parseCollectionInput({ ...valid, note: 'x'.repeat(500) }).note.length, 500);
});
