import test from 'node:test';
import assert from 'node:assert/strict';
import BookingPaymentRecord from '../../../models/BookingPaymentRecord.js';
import {
  computePaymentAllocation, inferAllocationFromAmount, validateAllocation, summarizeLedger, isLedgerComplete,
  getBalanceBlockReason, planBalancePayment
} from '../bookingLedger.js';

// Không cần database: kiểm tra phần tính toán và luật dữ liệu của sổ thu chi.
const booking = { _id: 'b1', finalAmount: 2000000, depositAmount: 3000000, holdFee: 500000 };
const record = (component, type, amount, status = 'completed') => ({ component, type, amount, status });

test('hold chỉ trả phí giữ chỗ vào tiền thuê; full chỉ trả đủ tiền thuê (thế chấp là khoản riêng)', () => {
  assert.deepEqual(computePaymentAllocation(booking, 'hold'), { rental: 500000, deposit: 0 });
  assert.deepEqual(computePaymentAllocation(booking, 'full'), { rental: 2000000, deposit: 0 });
});

test('lệnh cũ không có allocation vẫn được suy ra theo quy tắc cũ (trả đủ cũ gồm cả thế chấp)', () => {
  assert.deepEqual(inferAllocationFromAmount(booking, 500000), { rental: 500000, deposit: 0 });
  assert.deepEqual(inferAllocationFromAmount(booking, 5000000), { rental: 2000000, deposit: 3000000 });
});

test('allocation hợp lệ phải đúng tổng, là số nguyên và thế chấp chỉ 0 hoặc đủ', () => {
  assert.deepEqual(validateAllocation(booking, 5000000, { rental: 2000000, deposit: 3000000 }), { rental: 2000000, deposit: 3000000 });
  assert.deepEqual(validateAllocation(booking, 500000, { rental: 500000, deposit: 0 }), { rental: 500000, deposit: 0 });
  assert.throws(() => validateAllocation(booking, 5000000, { rental: 2500000, deposit: 2500000 }), /Deposit must be paid in full/);
  assert.throws(() => validateAllocation(booking, 5000000, { rental: 1000000, deposit: 3000000 }), /does not add up/);
  assert.throws(() => validateAllocation(booking, 100, { rental: -100, deposit: 200 }), /Invalid payment allocation/);
  assert.throws(() => validateAllocation(booking, 100.5, { rental: 100.5, deposit: 0 }), /Invalid payment allocation/);
  assert.throws(() => validateAllocation(booking, 100, undefined), /Invalid payment allocation/);
});

test('tổng hợp sổ: giữ chỗ chưa thu thế chấp', () => {
  const summary = summarizeLedger(booking, [record('rental', 'payment', 500000)]);
  assert.deepEqual(summary.rental, { due: 2000000, collected: 500000, refunded: 0, outstanding: 1500000 });
  assert.deepEqual(summary.deposit, { due: 3000000, collected: 0, refunded: 0, deducted: 0, held: 0, outstanding: 3000000 });
});

test('tổng hợp sổ: trả đủ thì không còn khoản nào phải thu', () => {
  const summary = summarizeLedger(booking, [record('rental', 'payment', 2000000), record('deposit', 'payment', 3000000)]);
  assert.equal(summary.rental.outstanding, 0);
  assert.equal(summary.deposit.outstanding, 0);
  assert.equal(summary.deposit.held, 3000000);
});

test('thế chấp đang giữ = đã thu - đã hoàn - đã khấu trừ, độc lập với tiền thuê', () => {
  const summary = summarizeLedger(booking, [
    record('rental', 'payment', 2000000),
    record('rental', 'refund', 2000000),
    record('deposit', 'payment', 3000000),
    record('deposit', 'refund', 2200000),
    record('deposit', 'deduction', 300000)
  ]);
  assert.equal(summary.deposit.held, 500000);
  assert.equal(summary.rental.refunded, 2000000);
  // Hoàn tiền không làm phát sinh lại khoản phải thu.
  assert.equal(summary.rental.outstanding, 0);
  assert.equal(summary.deposit.outstanding, 0);
});

test('chỉ tính các dòng đã hoàn tất', () => {
  const summary = summarizeLedger(booking, [
    record('rental', 'payment', 500000),
    record('rental', 'payment', 700000, 'pending'),
    record('rental', 'payment', 700000, 'failed'),
    record('rental', 'payment', 700000, 'cancelled')
  ]);
  assert.equal(summary.rental.collected, 500000);
});

test('sổ có đầy đủ chỉ khi đơn có ledgerVersion', () => {
  assert.equal(isLedgerComplete({ paymentStatus: 'paid' }), false);
  assert.equal(isLedgerComplete({ paymentStatus: 'paid', ledgerVersion: 1 }), true);
});

const baseRecord = { booking: '507f1f77bcf86cd799439011', component: 'rental', type: 'payment', amount: 1000, method: 'vnpay' };
// validate() (bất đồng bộ) chạy cả luật tùy chỉnh của model; trả về lỗi hoặc null.
const check = (fields) => new BookingPaymentRecord(fields).validate().then(() => null, (error) => error);

test('dòng sổ hợp lệ qua kiểm tra dữ liệu', async () => {
  assert.equal(await check(baseRecord), null);
});

test('dòng sổ phải có số tiền nguyên dương và phương thức (trừ khấu trừ)', async () => {
  assert.ok(await check({ ...baseRecord, amount: 0 }));
  assert.ok(await check({ ...baseRecord, amount: 10.5 }));
  assert.ok(await check({ ...baseRecord, method: undefined }));
  assert.equal(await check({ ...baseRecord, component: 'deposit', type: 'deduction', method: undefined }), null);
});

test('hoàn tiền phải gắn khoản thu gốc; khoản thu không có khoản gốc; chỉ khấu trừ thế chấp', async () => {
  const parent = '507f1f77bcf86cd799439012';
  assert.ok(await check({ ...baseRecord, type: 'refund' }));
  assert.equal(await check({ ...baseRecord, type: 'refund', parentRecord: parent }), null);
  assert.ok(await check({ ...baseRecord, parentRecord: parent }));
  assert.ok(await check({ ...baseRecord, type: 'deduction', method: undefined }));
});

// ---- Thanh toán phần còn lại (D1b) ----
const confirmed = { ...booking, status: 'confirmed', paymentStatus: 'paid', ledgerVersion: 1, needsReview: false };

test('chỉ đơn đã xác nhận, đã thanh toán, có sổ đầy đủ và không cần xử lý mới được trả phần còn lại', () => {
  assert.equal(getBalanceBlockReason(confirmed), null);
  assert.equal(getBalanceBlockReason({ ...confirmed, needsReview: true }), 'needs_review');
  assert.equal(getBalanceBlockReason({ ...confirmed, status: 'pending', paymentStatus: 'pending' }), 'not_payable');
  assert.equal(getBalanceBlockReason({ ...confirmed, status: 'ongoing' }), 'not_payable');
  assert.equal(getBalanceBlockReason({ ...confirmed, status: 'cancelled' }), 'not_payable');
  assert.equal(getBalanceBlockReason({ ...confirmed, ledgerVersion: undefined }), 'legacy_booking');
});

test('phần còn lại sau khi giữ chỗ = tiền thuê còn thiếu + toàn bộ thế chấp', () => {
  const plan = planBalancePayment(confirmed, [record('rental', 'payment', 500000)]);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.allocation, { rental: 1500000, deposit: 3000000 });
  assert.equal(plan.amount, 4500000);
  // Kết quả luôn hợp lệ với luật chia tiền (thế chấp trọn gói).
  assert.doesNotThrow(() => validateAllocation(confirmed, plan.amount, plan.allocation));
});

test('đã trả đủ tiền thuê thì chỉ còn thế chấp; đã thu hết thì không còn gì để trả', () => {
  const rentalOnly = planBalancePayment(confirmed, [record('rental', 'payment', 2000000)]);
  assert.deepEqual(rentalOnly.allocation, { rental: 0, deposit: 3000000 });
  const all = planBalancePayment(confirmed, [record('rental', 'payment', 2000000), record('deposit', 'payment', 3000000)]);
  assert.deepEqual([all.ok, all.code], [false, 'nothing_due']);
});

test('đơn bị chặn thì không lập kế hoạch thanh toán', () => {
  assert.deepEqual(planBalancePayment({ ...confirmed, ledgerVersion: undefined }, []), { ok: false, code: 'legacy_booking' });
});
