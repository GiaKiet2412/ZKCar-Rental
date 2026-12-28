import { useEffect, useState } from "react";
import API from "../../api/axios";

const money = (value) => new Intl.NumberFormat("vi-VN", { style: "currency", currency: "VND" }).format(value || 0);
const date = (value) => value ? new Date(value).toLocaleString("vi-VN") : "—";
const labels = { pending: "Chờ hoàn", completed: "Đã hoàn", failed: "Thất bại", cancelled: "Đã hủy" };
const methods = { vnpay: "VNPay", transfer: "Chuyển khoản", cash: "Tiền mặt" };

const AdminRefundQueue = ({ onViewBooking, refreshKey }) => {
  const [status, setStatus] = useState("pending");
  const [page, setPage] = useState(1);
  const [data, setData] = useState({ refunds: [], total: 0, totalPages: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    const load = async () => {
      setLoading(true);
      setError("");
      try {
        const response = await API.get(`api/bookings/admin/refunds?status=${status}&page=${page}&limit=20`);
        if (active) setData(response.data);
      } catch (err) {
        if (active) setError(err.response?.data?.message || "Không tải được danh sách hoàn tiền.");
      } finally {
        if (active) setLoading(false);
      }
    };
    load();
    return () => { active = false; };
  }, [status, page, refreshKey]);

  return (
    <section className="rounded-lg bg-white p-4 shadow-md space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Danh sách hoàn tiền</h2>
          <p className="text-sm text-gray-500">Tổng {data.total} lệnh hoàn · Chọn một đơn để xem chi tiết và xử lý.</p>
        </div>
        <select value={status} onChange={(event) => { setStatus(event.target.value); setPage(1); }} className="rounded border px-3 py-2 text-sm">
          <option value="pending">Chờ hoàn</option>
          <option value="completed">Đã hoàn</option>
          <option value="failed">Thất bại</option>
          <option value="cancelled">Đã hủy</option>
          <option value="all">Tất cả</option>
        </select>
      </div>
      {loading ? <p className="py-6 text-center text-sm text-gray-500">Đang tải...</p>
        : error ? <p role="alert" className="text-sm text-red-600">{error}</p>
          : data.refunds.length === 0 ? <p className="py-6 text-center text-sm text-gray-500">Không có lệnh hoàn phù hợp.</p>
            : (
              <div className="overflow-x-auto">
                <table className="min-w-full text-left text-sm">
                  <thead><tr className="border-b text-xs text-gray-500">
                    <th className="p-2">Thời gian</th><th className="p-2">Khách / đơn</th><th className="p-2">Khoản thu gốc</th>
                    <th className="p-2">Số hoàn</th><th className="p-2">Phương thức</th><th className="p-2">Trạng thái</th><th className="p-2"></th>
                  </tr></thead>
                  <tbody>
                    {data.refunds.map((row) => {
                      const booking = row.booking || {};
                      const customer = booking.user || booking.customerInfo || booking.guestInfo || {};
                      return <tr key={row._id} className="border-b">
                        <td className="whitespace-nowrap p-2">{date(row.createdAt)}</td>
                        <td className="p-2">
                          <p className="font-medium">{customer.name || "Khách hàng"}</p>
                          <p className="text-xs text-gray-500">#{String(booking._id || "").slice(-8).toUpperCase()} · {booking.vehicle?.name || "—"}</p>
                        </td>
                        <td className="p-2 whitespace-nowrap">{money(row.parentRecord?.amount)}</td>
                        <td className="p-2 whitespace-nowrap font-medium">{money(row.amount)}</td>
                        <td className="p-2">{methods[row.method] || row.method || "—"}</td>
                        <td className="p-2">{labels[row.status] || row.status}</td>
                        <td className="p-2"><button type="button" onClick={() => onViewBooking(booking._id)} disabled={!booking._id} className="whitespace-nowrap rounded border px-3 py-1.5 text-xs hover:bg-gray-50 disabled:opacity-50">Mở đơn</button></td>
                      </tr>;
                    })}
                  </tbody>
                </table>
              </div>
            )}
      {data.totalPages > 1 && (
        <div className="flex items-center justify-center gap-3 text-sm">
          <button type="button" onClick={() => setPage((value) => Math.max(1, value - 1))} disabled={page <= 1 || loading} className="rounded border px-3 py-1 disabled:opacity-40">Trước</button>
          <span>Trang {page}/{data.totalPages}</span>
          <button type="button" onClick={() => setPage((value) => Math.min(data.totalPages, value + 1))} disabled={page >= data.totalPages || loading} className="rounded border px-3 py-1 disabled:opacity-40">Sau</button>
        </div>
      )}
    </section>
  );
};

export default AdminRefundQueue;
