// Số tiền trên trang nằm cạnh nhãn chứ không có role riêng, nên phải đọc qua phần tử cha.
/* eslint-disable testing-library/no-node-access */
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import API from '../api/axios';
import VehicleDetail from '../pages/user/VehicleDetail';
import BookingConfirmation from '../pages/user/BookingConfirmation';

jest.mock('../api/axios', () => ({ __esModule: true, default: { get: jest.fn(), post: jest.fn() } }));
jest.mock('../components/user/Header', () => () => null);
jest.mock('../components/user/ImageGallery', () => () => null);
jest.mock('../components/user/TimeSelectionModal', () => () => null);
jest.mock('../components/user/DiscountModal', () => ({ onSelect }) => (
  <button onClick={() => onSelect({ code: 'SALE' })}>chọn mã SALE</button>
));
const mockSearch = {
  searchData: { pickupFull: '2027-02-01T09:00:00', returnFull: '2027-02-02T09:00:00' },
  setSearchData: () => {}
};
jest.mock('../context/SearchContext', () => ({ useSearch: () => mockSearch }));

const vnd = (value) => `${value.toLocaleString('vi-VN')} VNĐ`;

// Tổng trước giảm 891.200; giữ chỗ mặc định 500.000.
test.each([
  ['above the hold fee', 100000, 500000],
  ['below the hold fee', 800000, 91200],
  ['zero', 891200, 0]
])('hold amount shown before booking when the rental is %s', async (_name, discountAmount, expected) => {
  API.get.mockResolvedValue({ data: { _id: 'v1', name: 'Xe thử', pricePerHour: 100000, images: [] } });
  API.post.mockImplementation((url) => Promise.resolve({
    data: url.endsWith('/check-availability')
      ? { available: true }
      : { valid: true, discount: { code: 'SALE', discountAmount } }
  }));
  render(
    <MemoryRouter initialEntries={['/vehicles/v1']}>
      <Routes>
        <Route path="/vehicles/:id" element={<VehicleDetail />} />
        <Route path="/booking/confirm" element={<BookingConfirmation />} />
      </Routes>
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByText('+ Áp dụng mã khuyến mãi'));
  fireEvent.click(screen.getByText('chọn mã SALE'));
  await screen.findByText('SALE');
  expect(screen.getByText((_, el) => el.tagName === 'P' && el.textContent.startsWith('Tổng giữ chỗ')).textContent)
    .toBe(`Tổng giữ chỗ: ${vnd(expected)}`);

  fireEvent.click(screen.getByText('Thuê xe ngay'));
  const step = await screen.findByText('Thanh toán giữ chỗ qua KIETCAR');
  expect(step.parentElement.textContent).toContain(vnd(expected));
});
