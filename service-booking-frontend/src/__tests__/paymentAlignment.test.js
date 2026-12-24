import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import API from '../api/axios';
import PaymentPage from '../pages/user/PaymentPage';
import BookingDetail from '../pages/user/BookingDetail';
import PaymentSuccess from '../pages/user/PaymentSuccess';
import { getCheckoutAmount, getRecordedPayment } from '../utils/paymentDisplayUtils';

jest.mock('../api/axios', () => ({ __esModule: true, default: { get: jest.fn(), post: jest.fn() } }));

const booking = (over = {}) => ({
  _id: '64b000000000000000000001',
  pickupDate: '2027-01-10T01:00:00.000Z',
  returnDate: '2027-01-11T01:00:00.000Z',
  originalAmount: 1200000,
  finalAmount: 1200000,
  depositAmount: 3000000,
  holdFee: 500000,
  status: 'pending',
  paymentStatus: 'pending',
  paymentType: 'hold',
  paymentMethod: 'vnpay',
  paidAmount: 0,
  remainingAmount: 0,
  ...over
});
const paid = (over) => booking({ status: 'confirmed', paymentStatus: 'paid', paymentType: 'full', ...over });

const mockBooking = (data) => {
  API.get.mockImplementation((url) => Promise.resolve({
    data: url.endsWith('/balance-due') ? { success: true, payable: false } : { success: true, booking: data }
  }));
};

const renderAt = (path, route, element) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes><Route path={route} element={element} /></Routes>
  </MemoryRouter>
);
const money = (value) => new RegExp(value.toLocaleString('vi-VN').replace(/\./g, '\\.'));
const text = () => document.body.textContent;

beforeEach(() => jest.resetAllMocks());

test('checkout amount is the hold fee or the rental, never including the deposit', () => {
  expect(getCheckoutAmount(booking(), 'hold')).toBe(500000);
  expect(getCheckoutAmount(booking(), 'full')).toBe(1200000);
});

test('recorded payment uses stored amounts, including legacy orders that paid the deposit', () => {
  expect(getRecordedPayment(paid({ paidAmount: 4200000 })))
    .toEqual({ paidAmount: 4200000, remaining: 0, includesDeposit: true });
  expect(getRecordedPayment(paid({ paidAmount: 1200000, remainingAmount: 3000000 })))
    .toEqual({ paidAmount: 1200000, remaining: 3000000, includesDeposit: false });
  expect(getRecordedPayment(paid({ paidAmount: undefined })).paidAmount).toBeNull();
});

test.each([['hold', 500000], ['full', 1200000]])('PaymentPage sends the %s amount and shows the server error', async (option, amount) => {
  mockBooking(booking());
  API.post.mockRejectedValue({ response: { data: { message: 'Vui lòng tải lại trang và thử lại.' } } });
  jest.spyOn(console, 'error').mockImplementation(() => {});
  renderAt('/payment/b1', '/payment/:bookingId', <PaymentPage />);
  await screen.findByText('Thanh toán đặt xe');
  fireEvent.click(screen.getByRole('radio', { name: option === 'hold' ? /Thanh toán tiền giữ chỗ/ : /Trả đủ tiền thuê ngay/ }));
  fireEvent.click(screen.getByRole('radio', { name: /Ngân hàng NCB/ }));
  fireEvent.click(screen.getByRole('button', { name: money(amount) }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Vui lòng tải lại trang và thử lại.');
  expect(API.post).toHaveBeenCalledWith('/api/payment/create-payment-url',
    expect.objectContaining({ amount, paymentType: option }));
  expect(text()).not.toMatch(money(4200000));
});

test.each([
  ['new full order', { paidAmount: 1200000, remainingAmount: 3000000 }, 1200000, true],
  ['legacy full order', { paidAmount: 4200000, remainingAmount: 0 }, 4200000, false]
])('BookingDetail shows the recorded amount for a %s', async (_name, fields, shown, stillDue) => {
  mockBooking(paid(fields));
  renderAt('/booking/b1', '/booking/:bookingId', <BookingDetail />);
  const summary = await screen.findByTestId('paid-summary');
  expect(summary).toHaveTextContent(money(shown));
  expect(/Còn phải trả khi nhận xe/.test(summary.textContent)).toBe(stillDue);
});

test('BookingDetail does not claim a payment choice for an unpaid booking', async () => {
  mockBooking(booking());
  renderAt('/booking/b1', '/booking/:bookingId', <BookingDetail />);
  await screen.findByText('Chưa thanh toán');
  expect(screen.getByTestId('rental-subtotal')).toHaveTextContent(money(1200000));
  expect(text()).toContain('Trả đủ tiền thuê');
  expect(text()).not.toMatch(money(4200000));
});

test('PaymentSuccess does not guess the amount of a reconciliation payment', async () => {
  mockBooking(booking({ needsReview: true, paidAmount: 500000 }));
  jest.spyOn(console, 'log').mockImplementation(() => {});
  renderAt('/payment/success?bookingId=b1&reconciliation=required', '/payment/success', <PaymentSuccess />);
  expect(await screen.findByText('Đang xác minh')).toBeInTheDocument();
});

test.each([
  ['the URL flag', '&reconciliation=required', {}],
  ['the booking flag', '', { needsReview: true }]
])('PaymentSuccess ignores an earlier paidAmount when reconciliation comes from %s', async (_name, query, flags) => {
  mockBooking(paid({ paidAmount: 500000, paymentType: 'hold', ...flags }));
  jest.spyOn(console, 'log').mockImplementation(() => {});
  renderAt(`/payment/success?bookingId=b1${query}`, '/payment/success', <PaymentSuccess />);
  await screen.findByText('Thông tin khách hàng');
  expect(screen.getByText('Đang xác minh')).toBeInTheDocument();
  expect(text()).not.toMatch(money(500000));
});
