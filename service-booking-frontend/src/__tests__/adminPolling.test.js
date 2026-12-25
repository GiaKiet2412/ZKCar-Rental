import { useEffect } from 'react';
import { render, act } from '@testing-library/react';
import API from '../api/axios';
import { AdminRealtimeProvider, useAdminRealtime } from '../context/AdminRealtimeContext';

jest.mock('../api/axios', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), put: jest.fn() }
}));

const HOUR = 60 * 60 * 1000;
const booking = (_id, status, from, to) => ({
  _id, status, paymentStatus: 'paid',
  pickupDate: new Date(Date.now() + from * HOUR).toISOString(),
  returnDate: new Date(Date.now() + to * HOUR).toISOString()
});

const Poller = () => {
  const { startPolling, fetchBookings } = useAdminRealtime();
  useEffect(() => { fetchBookings(); startPolling(); }, [fetchBookings, startPolling]);
  return null;
};

test('polling refreshes data and never changes a booking status', async () => {
  jest.useFakeTimers();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  API.get.mockImplementation((url) => Promise.resolve({
    data: url.includes('bookings/admin/all')
      ? { success: true, bookings: [booking('due', 'confirmed', -1, 5), booking('late', 'ongoing', -48, -24)] }
      : { success: true, statistics: {} }
  }));
  render(<AdminRealtimeProvider><Poller /></AdminRealtimeProvider>);
  await act(async () => {});
  API.get.mockClear();

  for (let i = 0; i < 3; i += 1) {
    await act(async () => { jest.advanceTimersByTime(30000); });
    // Một vòng polling có ba lần tải nối tiếp; chờ chúng chạy xong.
    await act(async () => {});
    await act(async () => {});
  }

  const urls = API.get.mock.calls.map(([url]) => url);
  expect(urls.filter((url) => url.includes('bookings/admin/all')).length).toBeGreaterThanOrEqual(3);
  expect(urls).toContain('api/vehicles');
  expect(API.patch).not.toHaveBeenCalled();
  expect(API.post).not.toHaveBeenCalled();
  jest.useRealTimers();
});
