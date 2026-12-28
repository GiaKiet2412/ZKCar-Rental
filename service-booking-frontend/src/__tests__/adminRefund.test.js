import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import API from '../api/axios';
import AdminRefundPanel from '../components/admin/AdminRefundPanel';
import AdminRefundQueue from '../components/admin/AdminRefundQueue';
import BookingPaymentPanel from '../components/admin/BookingPaymentPanel';

jest.mock('../api/axios', () => ({ get: jest.fn(), post: jest.fn(), patch: jest.fn() }));

const booking = { _id: 'b1', status: 'confirmed', paymentStatus: 'paid' };
const policy = {
  refundAmount: 400000, rentalContractAmount: 500000, rentalCollected: 500000, rentalRefunded: 0,
  feePercent: 20, policyFee: 100000, depositHeld: 0,
  allocations: [{ recordId: 'p1', method: 'vnpay', paidAt: '2026-12-01T00:00:00Z', paidAmount: 500000, refundAmount: 400000 }]
};
const unapplied = { refundAmount: 500000, rentalCollected: 500000, rentalRefunded: 0, depositUnapplied: 0, allocations: [] };
const httpError = (status, code, message) => Object.assign(new Error(message), { response: { status, data: { code, message } } });

const click = (name) => fireEvent.click(screen.getByRole('button', { name }));
const show = (extra = {}, props = {}) => {
  const onChanged = jest.fn();
  render(<AdminRefundPanel booking={{ ...booking, ...extra }} ledgerComplete records={[]} onChanged={onChanged} {...props} />);
  return onChanged;
};
const openPreview = async (data, button = 'Xem trước khoản hoàn') => {
  API.get.mockResolvedValue({ data: { preview: data } });
  click(button);
  const reason = await screen.findByPlaceholderText(/Nhập lý do/);
  fireEvent.change(reason, { target: { value: 'khách xin hủy' } });
};

beforeEach(() => jest.resetAllMocks());

test.each([
  ['vehicle conflict', { status: 'pending', paymentStatus: 'pending' }],
  ['cancelled before paying', { status: 'cancelled', paymentStatus: 'failed' }],
  ['paid before the ledger', { status: 'confirmed', paymentStatus: 'paid' }]
])('unapplied refund is reachable without a complete ledger: %s', async (_name, extra) => {
  render(<BookingPaymentPanel booking={{ ...booking, ...extra, needsReview: true }}
    summary={{ ledgerComplete: false, records: [] }} onCollected={() => {}} />);
  API.get.mockResolvedValue({ data: { preview: unapplied } });
  click('Xem trước khoản tiền cần hoàn');
  expect(await screen.findByText('Số tiền thuê sẽ hoàn')).toBeInTheDocument();
  expect(API.get).toHaveBeenCalledWith('api/bookings/b1/unapplied-refund');
  expect(screen.queryByText(/xử lý thủ công/)).not.toBeInTheDocument();
});

test('preview shows the fee rate and the source payment, and nothing is sent before confirming', async () => {
  show();
  await openPreview(policy);
  expect(screen.getByText('Phí hủy theo chính sách (20%)')).toBeInTheDocument();
  expect(screen.getByText('Hoàn vào khoản thu gốc')).toBeInTheDocument();
  click('Hủy đơn và hoàn tiền');
  expect(screen.getByText(/sẽ HỦY đơn đặt xe/)).toBeInTheDocument();
  expect(API.post).not.toHaveBeenCalled();
  click('Quay lại');
  expect(API.post).not.toHaveBeenCalled();
});

test('unapplied refund warns about no cancellation and reports a pending order', async () => {
  const onChanged = show({ needsReview: true });
  await openPreview(unapplied, 'Xem trước khoản tiền cần hoàn');
  API.post.mockResolvedValue({ data: { alreadyExecuted: false, refunds: [{ status: 'pending' }] } });
  click('Tạo lệnh hoàn');
  expect(screen.queryByText(/sẽ HỦY đơn/)).not.toBeInTheDocument();
  click('Xác nhận: Tạo lệnh hoàn');
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({
    refund: true, type: 'success', message: expect.stringMatching(/đang chờ chuyển tiền/)
  })));
});

test.each([
  ['no response', new Error('network')],
  ['server error', httpError(500, undefined, 'Lỗi khi hoàn tiền')]
])('retry after an unknown result reuses the same idempotency key: %s', async (_name, failure) => {
  const onChanged = show();
  await openPreview(policy);
  API.post.mockRejectedValueOnce(failure).mockResolvedValueOnce({ data: { alreadyExecuted: true, refunds: [{ status: 'completed' }] } });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hủy đơn và hoàn tiền' })).not.toBeDisabled());
    click('Hủy đơn và hoàn tiền');
    click('Xác nhận: Hủy đơn và hoàn tiền');
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(attempt + 1));
  }
  const [first, second] = API.post.mock.calls.map((call) => call[1]);
  expect(second).toEqual(first);
  expect(onChanged.mock.calls[0][0].type).toBe('error');
  expect(onChanged.mock.calls[1][0].message).toMatch(/từ lần gửi trước/);
});

test('the open preview survives a reload that fails', async () => {
  const summary = { ledgerComplete: true, records: [], rental: { collected: 0, refunded: 0, outstanding: 0 }, deposit: { collected: 0, held: 0, outstanding: 0 } };
  const view = (loadError) => <BookingPaymentPanel booking={booking} summary={summary} loadError={loadError} onCollected={() => {}} />;
  const { rerender } = render(view(false));
  await openPreview(policy);
  rerender(view(true));
  expect(screen.getByText('Số tiền thuê sẽ hoàn')).toBeInTheDocument();
  expect(screen.getByText(/số liệu có thể đã cũ/)).toBeInTheDocument();
});

test('a rejected refund drops the preview, reloads and reports an error', async () => {
  const onChanged = show();
  await openPreview(policy);
  API.post.mockRejectedValue(httpError(409, 'amount_changed', 'Số tiền hoàn đã thay đổi'));
  click('Hủy đơn và hoàn tiền');
  click('Xác nhận: Hủy đơn và hoàn tiền');
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith({ refund: true, type: 'error', message: 'Số tiền hoàn đã thay đổi' }));
  expect(screen.queryByText('Số tiền thuê sẽ hoàn')).not.toBeInTheDocument();
});

test('a double click on the confirmation sends one request', async () => {
  show();
  await openPreview(policy);
  let finish;
  API.post.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  click('Hủy đơn và hoàn tiền');
  const confirm = screen.getByRole('button', { name: 'Xác nhận: Hủy đơn và hoàn tiền' });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(API.post).toHaveBeenCalledTimes(1);
  finish({ data: { refunds: [] } });
  await waitFor(() => expect(screen.queryByText('Số tiền thuê sẽ hoàn')).not.toBeInTheDocument());
});

test('a zero refund can still cancel the booking, with its own confirmation and message', async () => {
  const onChanged = show();
  await openPreview({ ...policy, refundAmount: 0, feePercent: 100, policyFee: 500000, allocations: [] });
  API.post.mockResolvedValue({ data: { refunds: [] } });
  click('Hủy đơn, không hoàn tiền');
  expect(screen.getByText(/sẽ HỦY đơn đặt xe/)).toBeInTheDocument();
  click('Xác nhận: Hủy đơn, không hoàn tiền');
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith({ refund: true, type: 'success', message: 'Đã hủy đơn, không hoàn tiền.' }));
  expect(API.post.mock.calls[0][1].expectedRefundAmount).toBe(0);
});

test('a zero unapplied refund cannot be submitted', async () => {
  show({ needsReview: true });
  await openPreview({ ...unapplied, refundAmount: 0 }, 'Xem trước khoản tiền cần hoàn');
  expect(screen.getByRole('button', { name: 'Tạo lệnh hoàn' })).toBeDisabled();
});

const pending = [{ _id: 'r1', type: 'refund', status: 'pending', amount: 400000, method: 'transfer' }];
const noteBox = () => screen.getByPlaceholderText('Bắt buộc khi xác nhận đã hoàn');

test('completing a refund needs a note and a confirmation', async () => {
  const onChanged = show({}, { records: pending });
  click('Xác nhận đã chuyển');
  expect(screen.getByRole('alert')).toHaveTextContent('Cần nhập ghi chú');
  fireEvent.change(noteBox(), { target: { value: 'REF-1' } });
  click('Xác nhận đã chuyển');
  expect(API.patch).not.toHaveBeenCalled();
  API.patch.mockResolvedValue({ data: {} });
  click('Xác nhận: đã chuyển tiền');
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringMatching(/Đã xác nhận chuyển/) })));
  expect(API.patch).toHaveBeenCalledWith('api/bookings/b1/refunds/r1', { status: 'completed', note: 'REF-1' });
});

test('marking a refund failed is confirmed and reported as such', async () => {
  const onChanged = show({}, { records: pending });
  API.patch.mockResolvedValue({ data: {} });
  click('Đánh dấu thất bại');
  click('Xác nhận: thất bại');
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/thất bại/) })));
  expect(API.patch).toHaveBeenCalledWith('api/bookings/b1/refunds/r1', { status: 'failed' });
});

test('the refund queue loads again when a refund changes', async () => {
  API.get.mockResolvedValue({ data: { refunds: [], total: 0, totalPages: 0 } });
  const { rerender } = render(<AdminRefundQueue onViewBooking={() => {}} refreshKey={0} />);
  await screen.findByText('Không có lệnh hoàn phù hợp.');
  rerender(<AdminRefundQueue onViewBooking={() => {}} refreshKey={1} />);
  await waitFor(() => expect(API.get).toHaveBeenCalledTimes(2));
});

// Trọn luồng hoàn khoản chưa áp dụng của một đơn chưa có sổ đầy đủ, đi từ màn hình thu chi của đơn.
test.each([
  ['pending', /^Đã tạo lệnh hoàn 500\.000\s₫, đang chờ chuyển tiền\.$/],
  ['completed', /^Đã hoàn 500\.000\s₫ qua cổng giả lập\.$/]
])('creates an unapplied refund without a complete ledger: %s response', async (status, expectedMessage) => {
  const onCollected = jest.fn();
  render(<BookingPaymentPanel booking={{ _id: 'b1', status: 'pending', paymentStatus: 'pending', needsReview: true }}
    summary={{ ledgerComplete: false, records: [] }} onCollected={onCollected} />);
  API.get.mockResolvedValue({ data: { preview: {
    ...unapplied,
    allocations: [{ recordId: 'p1', method: 'vnpay', paidAt: '2026-12-01T00:00:00Z', paidAmount: 500000, refundAmount: 500000 }]
  } } });
  API.post.mockResolvedValue({ data: { success: true, alreadyExecuted: false, refunds: [{ _id: 'r1', status }] } });

  click('Xem trước khoản tiền cần hoàn');
  expect(await screen.findByText('Hoàn vào khoản thu gốc')).toBeInTheDocument();
  expect(API.get).toHaveBeenCalledTimes(1);
  expect(API.get).toHaveBeenCalledWith('api/bookings/b1/unapplied-refund');

  // Chưa nhập lý do thì chưa gửi được.
  expect(screen.getByRole('button', { name: 'Tạo lệnh hoàn' })).toBeDisabled();
  fireEvent.change(screen.getByPlaceholderText(/Nhập lý do/), { target: { value: '  khách trả trùng  ' } });
  click('Tạo lệnh hoàn');
  expect(API.post).not.toHaveBeenCalled();
  click('Xác nhận: Tạo lệnh hoàn');

  await waitFor(() => expect(onCollected).toHaveBeenCalledTimes(1));
  expect(API.post).toHaveBeenCalledTimes(1);
  const [endpoint, payload] = API.post.mock.calls[0];
  expect(endpoint).toBe('api/bookings/b1/unapplied-refund');
  // Chỉ đúng ba trường này: không gửi cause (hoàn khoản chưa áp dụng không hủy đơn).
  expect(payload).toEqual({
    reason: 'khách trả trùng',
    expectedRefundAmount: 500000,
    // Cùng định dạng mà server chấp nhận.
    idempotencyKey: expect.stringMatching(/^[A-Za-z0-9_-]{8,100}$/)
  });
  expect(onCollected).toHaveBeenCalledWith({ refund: true, type: 'success', message: expect.stringMatching(expectedMessage) });
  expect(screen.queryByText('Số tiền thuê sẽ hoàn')).not.toBeInTheDocument();
});
