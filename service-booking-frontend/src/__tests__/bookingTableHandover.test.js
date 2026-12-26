import { render, screen } from '@testing-library/react';
import BookingTable from '../components/admin/BookingTable';

const base = {
  _id: '0123456789abcdef01234567', status: 'confirmed', paymentStatus: 'paid', ledgerVersion: 1,
  remainingAmount: 0, finalAmount: 1000000, depositAmount: 3000000,
  pickupDate: '2030-01-01T00:00:00Z', returnDate: '2030-01-02T00:00:00Z'
};
const show = (extra) => render(
  <BookingTable bookings={[{ ...base, ...extra }]} onViewDetail={() => {}} onUpdateStatus={() => {}}
    onComplete={() => {}} getStatusText={(s) => s} getStatusColor={() => ''} />
);
const handover = () => screen.queryByTitle('Xác nhận bàn giao xe');
const collect = () => screen.queryByTitle(/Cần thu tiền/);

test.each([
  ['deposit still due', { collectionDue: { rental: 0, deposit: 3000000 } }, false],
  ['rental still due', { remainingAmount: 500000, collectionDue: { rental: 500000, deposit: 0 } }, false],
  ['both still due', { remainingAmount: 500000, collectionDue: { rental: 500000, deposit: 3000000 } }, false],
  ['all collected', { collectionDue: { rental: 0, deposit: 0 } }, true],
  ['legacy booking without a ledger', { ledgerVersion: undefined, remainingAmount: 500000 }, true],
  ['old server without collectionDue', { remainingAmount: 500000 }, false]
])('%s', (_name, extra, allowed) => {
  show(extra);
  expect(Boolean(handover())).toBe(allowed);
  expect(Boolean(collect())).toBe(!allowed);
});
