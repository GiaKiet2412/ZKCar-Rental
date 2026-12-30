import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import API from '../api/axios';
import AdminReconciliationPanel from '../components/admin/AdminReconciliationPanel';
import BookingDetailModal from '../components/admin/BookingDetailModal';

jest.mock('../api/axios', () => ({ get: jest.fn(), post: jest.fn(), patch: jest.fn() }));

const booking = { _id: 'b1', status: 'confirmed', paymentStatus: 'paid', needsReview: true };
const component = (rental = 0, applied = 0) => ({ unapplied: { remaining: rental }, total: {}, applied: { collected: applied } });
const event = (id, status) => ({ _id: id, orderId: `order-${id}`, amount: 500000, status, createdAt: '2026-12-01T00:00:00Z' });
const unverified = { code: 'payment_unverified', message: 'Có lệnh chưa có kết quả.', requiresAdminVerification: true, details: { eventIds: ['e2'] } };
const failed = { code: 'payment_failed_unverified', message: 'Có lệnh báo thất bại.', requiresAdminVerification: true, details: { eventIds: ['e1'] } };
const stillPending = { code: 'booking_still_pending', message: 'Đơn vẫn đang chờ.' };

const detail = ({ conditions = [], events = [], history = [], status = 'confirmed', needsReview = true, snapshot = 'snap-1', rental = 0, deposit = 0, paymentStatus = 'refunded', appliedRental = 0, appliedDeposit = 0 } = {}) => ({
  data: {
    booking: { status, needsReview, paymentStatus }, events, records: [], history, snapshot,
    assessment: { conditions, money: { rental: component(rental, appliedRental), deposit: component(deposit, appliedDeposit) } }
  }
});
const httpError = (status, code, message) => Object.assign(new Error(message), { response: { status, data: { code, message } } });
const closed = (extra = {}) => ({ data: { alreadyClosed: false, needsReview: false, resolution: { result: { outcome: 'closed' } }, ...extra } });

const getStatusText = (status) => ({ pending: 'Chờ xác nhận', confirmed: 'Đã xác nhận' }[status] || status);
const show = (extra = {}) => {
  const onChanged = jest.fn();
  render(<AdminReconciliationPanel booking={{ ...booking, ...extra }} getStatusText={getStatusText} onChanged={onChanged} />);
  return onChanged;
};
const button = (name) => screen.getByRole('button', { name });
const click = (name) => fireEvent.click(button(name));
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const reason = () => type('Lý do đóng đối soát', '  đã kiểm tra đủ  ');
const ready = () => screen.findByLabelText('Lý do đóng đối soát');
const confirmClose = async () => {
  await waitFor(() => expect(button('Đóng đối soát')).not.toBeDisabled());
  click('Đóng đối soát');
  click('Xác nhận: đóng đối soát');
};

beforeEach(() => jest.resetAllMocks());

test('a transaction still being processed blocks closing and is listed', async () => {
  API.get.mockResolvedValue(detail({
    events: [event('e9', 'received')],
    conditions: [{ code: 'payment_processing', message: 'Cổng đã báo thu tiền nhưng chưa chốt.' }]
  }));
  show();
  await ready();
  reason();
  expect(screen.getByText('Chưa thể đóng đối soát')).toBeInTheDocument();
  expect(screen.getByText(/Đã nhận tiền, chưa chốt vào đơn/)).toBeInTheDocument();
  expect(button('Đóng đối soát')).toBeDisabled();
});

test('unrefunded money points to the existing refund panel', async () => {
  API.get.mockResolvedValue(detail({ rental: 500000, conditions: [{ code: 'unapplied_rental_unrefunded', message: 'Còn tiền thuê chưa hoàn.' }] }));
  show();
  expect(await screen.findByText(/Quản lý hoàn tiền trong phần Thu chi/)).toBeInTheDocument();
});

test('unresolved deposit is shown as blocked by D4', async () => {
  API.get.mockResolvedValue(detail({
    deposit: 3000000,
    conditions: [{ code: 'deposit_unresolved', message: 'Còn tiền thế chấp.', details: { unapplied: 3000000, heldAfterBookingEnded: 0 } }]
  }));
  show();
  await ready();
  reason();
  expect(screen.getByText(/Chưa có chức năng hoàn hoặc xử lý tiền thế chấp \(D4\)/)).toBeInTheDocument();
  expect(button('Đóng đối soát')).toBeDisabled();
});

test('an eligible booking is closed once, only after confirming', async () => {
  API.get.mockResolvedValue(detail());
  let finish;
  API.post.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  const onChanged = show();
  await ready();
  reason();
  click('Đóng đối soát');
  expect(API.post).not.toHaveBeenCalled();
  const confirm = button('Xác nhận: đóng đối soát');
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(API.post).toHaveBeenCalledTimes(1);
  const [url, body] = API.post.mock.calls[0];
  expect(url).toBe('api/bookings/b1/reconciliation/close');
  expect(body).toEqual({
    reason: 'đã kiểm tra đủ', snapshot: 'snap-1', cancelPendingBooking: false,
    idempotencyKey: expect.stringMatching(/^[A-Za-z0-9_-]{8,100}$/)
  });
  finish(closed());
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith({ refund: true, type: 'success', message: 'Đã đóng đối soát.' }));
});

test('every unverified order must be ticked and explained; ids are sent sorted', async () => {
  API.get.mockResolvedValue(detail({ events: [event('e2', 'initiated'), event('e1', 'failed')], conditions: [unverified, failed] }));
  API.post.mockResolvedValue(closed());
  show();
  await ready();
  reason();
  fireEvent.click(screen.getByLabelText('Đã tra lệnh order-e2 trên cổng thanh toán'));
  type('Kết quả xác minh với cổng thanh toán', 'đã tra cổng');
  expect(button('Đóng đối soát')).toBeDisabled();
  fireEvent.click(screen.getByLabelText('Đã tra lệnh order-e1 trên cổng thanh toán'));
  await confirmClose();
  await waitFor(() => expect(API.post).toHaveBeenCalled());
  expect(API.post.mock.calls[0][1].verification).toEqual({ eventIds: ['e1', 'e2'], reason: 'đã tra cổng' });
});

test('a pending booking can only be closed by choosing to cancel it', async () => {
  API.get.mockResolvedValue(detail({ status: 'pending', conditions: [stillPending] }));
  API.post.mockResolvedValue(closed({ resolution: { result: { outcome: 'cancelled' } } }));
  const onChanged = show({ status: 'pending', paymentStatus: 'refunded' });
  await ready();
  reason();
  expect(button('Đóng đối soát')).toBeDisabled();
  fireEvent.click(screen.getByLabelText('Hủy đơn chờ khi đóng'));
  click('Hủy đơn và đóng đối soát');
  expect(screen.getByText(/Đơn sẽ bị HỦY/)).toBeInTheDocument();
  click('Xác nhận: hủy đơn và đóng');
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ message: 'Đã đóng đối soát và hủy đơn chờ.' })));
  expect(API.post.mock.calls[0][1].cancelPendingBooking).toBe(true);
});

test.each([
  ['a paid status', { paymentStatus: 'paid' }, /đã thanh toán/],
  ['applied rental money', { appliedRental: 500000 }, /Tiền thuê đã áp dụng vào đơn: 500\.000/],
  ['applied deposit money', { appliedDeposit: 3000000 }, /Tiền thế chấp đã áp dụng vào đơn: 3\.000\.000/]
])('pending cancellation is disabled and explained for %s', async (_, extra, text) => {
  API.get.mockResolvedValue(detail({ status: 'pending', conditions: [stillPending], ...extra }));
  show({ status: 'pending' });
  await ready();
  reason();
  expect(screen.getByText(text)).toBeInTheDocument();
  const checkbox = screen.getByLabelText('Hủy đơn chờ khi đóng');
  expect(checkbox).toBeDisabled();
  fireEvent.click(checkbox);
  expect(checkbox).not.toBeChecked();
  expect(screen.queryByRole('button', { name: 'Hủy đơn và đóng đối soát' })).not.toBeInTheDocument();
  expect(button('Đóng đối soát')).toBeDisabled();
  expect(API.post).not.toHaveBeenCalled();
});

test('a chosen cancellation is withdrawn when reloaded data makes it unsafe', async () => {
  const pending = { status: 'pending', conditions: [stillPending] };
  API.get.mockResolvedValueOnce(detail(pending)).mockResolvedValue(detail({ ...pending, snapshot: 'snap-2', appliedRental: 500000 }));
  show({ status: 'pending' });
  await ready();
  reason();
  fireEvent.click(screen.getByLabelText('Hủy đơn chờ khi đóng'));
  click('Hủy đơn và đóng đối soát');
  click('Tải lại đối soát');
  await waitFor(() => expect(screen.getByLabelText('Hủy đơn chờ khi đóng')).toBeDisabled());
  expect(screen.getByLabelText('Hủy đơn chờ khi đóng')).not.toBeChecked();
  expect(screen.queryByRole('button', { name: /Xác nhận/ })).not.toBeInTheDocument();
  expect(button('Đóng đối soát')).toBeDisabled();
  expect(API.post).not.toHaveBeenCalled();
});

test('stale data: shows the server message, reloads and drops the previous ticks', async () => {
  const data = { events: [event('e2', 'initiated')], conditions: [unverified] };
  API.get.mockResolvedValueOnce(detail(data)).mockResolvedValue(detail({ ...data, snapshot: 'snap-2' }));
  API.post.mockRejectedValue(httpError(409, 'state_changed', 'Dữ liệu đã thay đổi sau khi bạn xem.'));
  show();
  await ready();
  reason();
  type('Kết quả xác minh với cổng thanh toán', 'đã tra cổng');
  fireEvent.click(screen.getByRole('checkbox'));
  await confirmClose();
  expect(await screen.findByText('Dữ liệu đã thay đổi sau khi bạn xem.')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('checkbox')).not.toBeChecked());
  expect(button('Đóng đối soát')).toBeDisabled();
});

test('a server refusal shows the reloaded blocking condition', async () => {
  API.get.mockResolvedValueOnce(detail())
    .mockResolvedValue(detail({ snapshot: 'snap-2', conditions: [{ code: 'ledger_missing', message: 'Thiếu dòng thu trong sổ.' }] }));
  API.post.mockRejectedValue(httpError(409, 'review_blocked', 'Chưa thể đóng đối soát vì còn điều kiện chưa đạt.'));
  show();
  await ready();
  reason();
  await confirmClose();
  expect(await screen.findByText('Thiếu dòng thu trong sổ.')).toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveTextContent('còn điều kiện chưa đạt');
});

test('retry after an unknown result reuses the key; editing the reason makes a new one', async () => {
  API.get.mockResolvedValue(detail());
  API.post.mockRejectedValue(new Error('network'));
  show();
  await ready();
  reason();
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (attempt === 3) type('Lý do đóng đối soát', 'lý do khác');
    await confirmClose();
    await waitFor(() => expect(button('Đóng đối soát')).not.toBeDisabled());
    expect(API.post).toHaveBeenCalledTimes(attempt);
  }
  const keys = API.post.mock.calls.map((call) => call[1].idempotencyKey);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
  expect(screen.getByRole('alert')).toHaveTextContent('Chưa xác định được kết quả');
});

test('a closed booking shows its history and keeps the two statuses apart', async () => {
  API.get.mockResolvedValue(detail({
    needsReview: false,
    history: [{ at: '2026-12-02T00:00:00Z', by: 'admin-abc123', reason: 'đã hoàn đủ', reviewReason: 'vehicle_not_available', result: { outcome: 'cancelled' } }]
  }));
  show({ needsReview: false });
  expect(await screen.findByText('Lịch sử đối soát')).toBeInTheDocument();
  expect(screen.getByText('Đã đóng')).toBeInTheDocument();
  expect(screen.getByText('Đã xác nhận')).toBeInTheDocument();
  expect(screen.getByText(/đã đóng và hủy đơn chờ/)).toBeInTheDocument();
  expect(screen.queryByLabelText('Lý do đóng đối soát')).not.toBeInTheDocument();
});

test('a booking that never needed review shows nothing', async () => {
  API.get.mockResolvedValue(detail({ needsReview: false }));
  show({ needsReview: false });
  await waitFor(() => expect(API.get).toHaveBeenCalled());
  expect(screen.queryByRole('region', { name: 'Đối soát' })).not.toBeInTheDocument();
});

test('a load error is reported and can be retried', async () => {
  API.get.mockRejectedValueOnce(httpError(500, undefined, 'Lỗi khi tải thông tin đối soát')).mockResolvedValue(detail());
  show();
  expect(await screen.findByRole('alert')).toHaveTextContent('Lỗi khi tải thông tin đối soát');
  fireEvent.click(screen.getAllByRole('button', { name: 'Tải lại đối soát' })[1]);
  expect(await ready()).toBeInTheDocument();
});

test('inside the booking detail, closing reloads the booking through the page', async () => {
  API.get.mockImplementation((url) => Promise.resolve(url.endsWith('/reconciliation')
    ? detail()
    : { data: { success: true, ledgerComplete: false, records: [] } }));
  API.post.mockResolvedValue(closed());
  const onRefresh = jest.fn();
  render(<BookingDetailModal booking={{ ...booking, vehicle: {}, createdAt: '2026-12-01', updatedAt: '2026-12-01' }}
    onClose={() => {}} onRefresh={onRefresh} getStatusText={getStatusText} getStatusColor={() => ''} />);
  await ready();
  reason();
  await confirmClose();
  await waitFor(() => expect(onRefresh).toHaveBeenCalledWith('b1', { refund: true, type: 'success', message: 'Đã đóng đối soát.' }));
});
