// Số tiền trên trang nằm cạnh nhãn chứ không có role riêng, nên phải đọc qua phần tử cha.
/* eslint-disable testing-library/no-node-access */
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import API from '../api/axios';
import VehicleDetail from '../pages/user/VehicleDetail';
import BookingConfirmation from '../pages/user/BookingConfirmation';
import { getPreviewAmounts } from '../utils/couponPreviewUtils';

jest.mock('../api/axios', () => ({ __esModule: true, default: { get: jest.fn(), post: jest.fn() } }));
jest.mock('../components/user/Header', () => () => null);
jest.mock('../components/user/ImageGallery', () => () => null);
jest.mock('../components/user/TimeSelectionModal', () => () => null);
jest.mock('../components/user/DiscountModal', () => ({ onSelect }) => (
  <button onClick={() => onSelect({ code: 'SALE' })}>chọn mã SALE</button>
));
const mockSearch = {
  searchData: { pickupFull: '2027-02-01T09:00:00', returnFull: '2027-02-02T09:00:00', location: 'Quận 1' },
  setSearchData: () => {}
};
jest.mock('../context/SearchContext', () => ({ useSearch: () => mockSearch }));

// 100.000đ/giờ x 24h: thuê 800.000, bảo hiểm premium 11.200, VAT 80.000.
const vehicle = { _id: 'v1', name: 'Xe thử', pricePerHour: 100000, images: [], locationPickUp: 'Bãi xe' };
const GROSS = 891200;

// Số thô mà /validate sẽ trả; mỗi lần gọi lấy phần tử kế tiếp, phần tử cuối được giữ lại.
let rawAmounts;
beforeEach(() => {
  API.get.mockResolvedValue({ data: vehicle });
  API.post.mockImplementation((url) => {
    if (url.endsWith('/check-availability')) return Promise.resolve({ data: { available: true } });
    const discountAmount = rawAmounts.length > 1 ? rawAmounts.shift() : rawAmounts[0];
    return Promise.resolve({ data: { valid: true, discount: { code: 'SALE', discountAmount } } });
  });
});

const vnd = (value) => `${value.toLocaleString('vi-VN')} VNĐ`;
const lineText = (label) => screen.getByText((_, el) => el.tagName === 'P' && el.textContent.startsWith(label)).textContent;
const expectCardTotal = (value) => expect(lineText('Tổng cộng tiền thuê')).toBe(`Tổng cộng tiền thuê: ${vnd(value)}`);

const openPage = async () => {
  render(
    <MemoryRouter initialEntries={['/vehicles/v1']}>
      <Routes>
        <Route path="/vehicles/:id" element={<VehicleDetail />} />
        <Route path="/booking/confirm" element={<BookingConfirmation />} />
      </Routes>
    </MemoryRouter>
  );
  await screen.findByText('Thuê xe ngay');
};
const applyCoupon = async () => {
  fireEvent.click(screen.getByText('+ Áp dụng mã khuyến mãi'));
  fireEvent.click(screen.getByText('chọn mã SALE'));
  await screen.findByText('SALE');
};
const goToConfirmation = async () => {
  fireEvent.click(screen.getByText('Thuê xe ngay'));
  await screen.findByText('Giảm giá (SALE):');
};
const expectConfirmation = (discount, total) => {
  expect(screen.getByText('Giảm giá (SALE):').parentElement.textContent).toContain(`-${vnd(discount)}`);
  expect(screen.getByText('Tổng cộng tiền thuê:').parentElement.textContent).toContain(vnd(total));
};

// /validate được mock: các ca này chỉ kiểm tra việc giới hạn và hiển thị số API trả về.
// Công thức percent / maxDiscountAmount được test ở backend (publicDiscountValidation, createBookingCoupon).
test.each([
  ['below the total', 100000, 100000],
  ['equal to the total', GROSS, GROSS],
  ['above the total', 2000000, GROSS]
])('API discount %s: pricing card and confirmation agree', async (_name, raw, expected) => {
  rawAmounts = [raw];
  await openPage();
  await applyCoupon();
  expect(screen.getByText(`- ${vnd(expected)}`)).toBeInTheDocument();
  expectCardTotal(GROSS - expected);
  await goToConfirmation();
  expectConfirmation(expected, GROSS - expected);
});

const validateCalls = () => API.post.mock.calls.filter(([url]) => url === '/api/discounts/validate');

test('without a coupon the total is unchanged and no discount is shown', async () => {
  await openPage();
  expectCardTotal(GROSS);
  fireEvent.click(screen.getByText('Thuê xe ngay'));
  expect((await screen.findByText('Tổng cộng tiền thuê:')).parentElement.textContent).toContain(vnd(GROSS));
  expect(screen.queryByText(/Giảm giá \(/)).not.toBeInTheDocument();
});

test('the clamp follows insurance and delivery fee changes after a coupon is chosen', async () => {
  rawAmounts = [2000000];
  await openPage();
  await applyCoupon();
  expect(screen.getByText(`- ${vnd(GROSS)}`)).toBeInTheDocument();

  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'basic' } });
  expect(screen.getByText(`- ${vnd(889600)}`)).toBeInTheDocument();

  fireEvent.click(screen.getByText('KIETCAR giao & nhận xe tại'));
  expect(screen.getByText(`- ${vnd(1189600)}`)).toBeInTheDocument();

  fireEvent.click(screen.getByRole('checkbox'));
  expect(screen.getByText(`- ${vnd(1039600)}`)).toBeInTheDocument();
  expectCardTotal(0);

  fireEvent.click(screen.getByText('Khách nhận tại vị trí xe đậu'));
  expect(screen.getByText(`- ${vnd(889600)}`)).toBeInTheDocument();
});

test('a discount below the total keeps its value while fees change', async () => {
  rawAmounts = [100000];
  await openPage();
  await applyCoupon();
  fireEvent.click(screen.getByText('KIETCAR giao & nhận xe tại'));
  expect(screen.getByText(`- ${vnd(100000)}`)).toBeInTheDocument();
  expectCardTotal(GROSS + 300000 - 100000);
  await goToConfirmation();
  expectConfirmation(100000, GROSS + 300000 - 100000);
});

test.each([
  ['lower', 100000, 50000, 50000],
  ['higher and above the total', 100000, 2000000, GROSS]
])('confirmation uses the newest validate result when it is %s', async (_name, chosen, latest, expected) => {
  // Lần 1 khi chọn mã, lần 2 ngay trước khi navigate.
  rawAmounts = [chosen, latest];
  await openPage();
  await applyCoupon();
  expect(screen.getByText(`- ${vnd(chosen)}`)).toBeInTheDocument();
  expect(validateCalls()).toHaveLength(1);
  await goToConfirmation();
  // Số "latest" chỉ đến từ lần gọi thứ hai, tức lần kiểm tra ngay trước khi navigate.
  expect(validateCalls()).toHaveLength(2);
  expectConfirmation(expected, GROSS - expected);
});

test('getPreviewAmounts rounds and never goes below zero', () => {
  const fees = { rentFee: 800000, insuranceFee: 11200, VAT: 80000, deliveryFee: 0 };
  expect(getPreviewAmounts({ ...fees, discountAmount: 1000.6 })).toEqual({ discountAmount: 1001, totalRounded: 890199 });
  expect(getPreviewAmounts({ ...fees, discountAmount: -5 })).toEqual({ discountAmount: 0, totalRounded: GROSS });
  expect(getPreviewAmounts({ ...fees })).toEqual({ discountAmount: 0, totalRounded: GROSS });
});
