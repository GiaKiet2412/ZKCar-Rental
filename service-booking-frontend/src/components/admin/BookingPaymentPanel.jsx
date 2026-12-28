import { useState } from "react";
import { FaMoneyBillWave } from "react-icons/fa";
import API from "../../api/axios";
import AdminRefundPanel from "./AdminRefundPanel";

const formatCurrency = (amount) =>
  new Intl.NumberFormat("vi-VN", { style: "currency", currency: "VND" }).format(amount || 0);

const COMPONENT_TEXT = { rental: "Tiền thuê", deposit: "Thế chấp" };
const TYPE_TEXT = { payment: "Thu", refund: "Hoàn", deduction: "Khấu trừ" };
const METHOD_TEXT = { vnpay: "Cổng thanh toán", cash: "Tiền mặt", transfer: "Chuyển khoản" };
const STATUS_TEXT = { pending: "Đang xử lý", completed: "Hoàn tất", failed: "Thất bại", cancelled: "Đã hủy" };

// Mã chống gửi trùng: tạo mới mỗi lần mở form, gửi lại cùng mã thì hệ thống không thu lần hai.
const newRequestKey = () => (
  typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `k${Date.now()}${Math.random().toString(36).slice(2, 10)}`
);

const formatDateTime = (value) => (value ? new Date(value).toLocaleString("vi-VN") : "");

// Sổ thu chi của đơn + form ghi nhận khách trả nốt khi nhận xe. Số tiền không nhập tay:
// hệ thống tự tính đúng phần còn thiếu, admin chỉ chọn hình thức thu và xác nhận.
const BookingPaymentPanel = ({ booking, summary, loadError, onCollected }) => {
  const [open, setOpen] = useState(false);
  const [method, setMethod] = useState("cash");
  const [note, setNote] = useState("");
  const [requestKey, setRequestKey] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  // Tải lại thất bại nhưng còn số liệu cũ: giữ nguyên màn hình, để không mất form hoàn tiền đang dở.
  if (loadError && !summary) {
    return <p className="text-sm text-red-600">Không tải được sổ thu chi của đơn này.</p>;
  }
  if (!summary) return <p className="text-sm text-gray-500">Đang tải sổ thu chi...</p>;
  if (!summary.ledgerComplete) {
    return (
      <div className="space-y-3">
        <p className="text-sm text-gray-600">
          {booking.paymentStatus === "paid" || booking.paidAt
            ? "Đơn này được thanh toán trước khi có sổ thu chi nên không có chi tiết thu chi. Việc giao xe vẫn xử lý như trước."
            : "Đơn này chưa có khoản thanh toán nào được áp dụng nên không có chi tiết thu chi."}
        </p>
        {loadError && <p className="text-sm text-red-600">Không tải lại được sổ thu chi, số liệu có thể đã cũ.</p>}
        <AdminRefundPanel booking={booking} records={summary.records || []} ledgerComplete={summary.ledgerComplete} onChanged={onCollected} />
      </div>
    );
  }

  const { rental, deposit, records } = summary;
  const outstanding = rental.outstanding + deposit.outstanding;
  const canCollect = booking.status === "confirmed" && booking.paymentStatus === "paid" && !booking.needsReview && outstanding > 0;

  const openForm = () => {
    setRequestKey(newRequestKey());
    setMethod("cash");
    setNote("");
    setError("");
    setOpen(true);
  };

  const submit = async () => {
    setSubmitting(true);
    setError("");
    try {
      await API.post(`api/bookings/${booking._id}/collect-payment`, {
        method, note: note.trim() || undefined, expectedAmount: outstanding, idempotencyKey: requestKey,
      });
      setOpen(false);
      await onCollected();
    } catch (err) {
      setError(err.response?.data?.message || "Không ghi nhận được khoản thu, vui lòng thử lại.");
      // Số tiền đã đổi: tải lại sổ để thấy số mới.
      if (err.response?.data?.code === "amount_changed") {
        setOpen(false);
        await onCollected({ silent: true });
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-4">
      {loadError && <p className="text-sm text-red-600">Không tải lại được sổ thu chi, số liệu có thể đã cũ.</p>}
      <div className="grid grid-cols-2 gap-4">
        <div className="bg-gray-50 rounded-lg p-3 space-y-1 text-sm">
          <p className="font-semibold">Tiền thuê</p>
          <p className="flex justify-between"><span>Đã thu</span><span>{formatCurrency(rental.collected)}</span></p>
          <p className="flex justify-between"><span>Đã hoàn</span><span>{formatCurrency(rental.refunded)}</span></p>
          <p className={`flex justify-between font-medium ${rental.outstanding > 0 ? "text-orange-600" : "text-green-600"}`}>
            <span>Còn thiếu</span><span>{formatCurrency(rental.outstanding)}</span>
          </p>
        </div>
        <div className="bg-gray-50 rounded-lg p-3 space-y-1 text-sm">
          <p className="font-semibold">Tiền thế chấp</p>
          <p className="flex justify-between"><span>Đã thu</span><span>{formatCurrency(deposit.collected)}</span></p>
          <p className="flex justify-between"><span>Đang giữ</span><span>{formatCurrency(deposit.held)}</span></p>
          <p className={`flex justify-between font-medium ${deposit.outstanding > 0 ? "text-orange-600" : "text-green-600"}`}>
            <span>Còn thiếu</span><span>{formatCurrency(deposit.outstanding)}</span>
          </p>
        </div>
      </div>

      {records.length > 0 && (
        <div className="overflow-x-auto">
          <table className="min-w-full text-xs">
            <thead>
              <tr className="text-left text-gray-500">
                <th className="py-1 pr-3">Thời gian</th>
                <th className="py-1 pr-3">Khoản</th>
                <th className="py-1 pr-3">Loại</th>
                <th className="py-1 pr-3 text-right">Số tiền</th>
                <th className="py-1 pr-3">Hình thức</th>
                <th className="py-1 pr-3">Người ghi</th>
                <th className="py-1">Ghi chú</th>
              </tr>
            </thead>
            <tbody>
              {records.map((record) => (
                <tr key={record._id} className="border-t">
                  <td className="py-1 pr-3 whitespace-nowrap">{formatDateTime(record.occurredAt)}</td>
                  <td className="py-1 pr-3">{COMPONENT_TEXT[record.component] || record.component}</td>
                  <td className="py-1 pr-3">
                    {TYPE_TEXT[record.type] || record.type}
                    {record.status !== "completed" && ` (${STATUS_TEXT[record.status] || record.status})`}
                  </td>
                  <td className="py-1 pr-3 text-right whitespace-nowrap">{formatCurrency(record.amount)}</td>
                  <td className="py-1 pr-3">{METHOD_TEXT[record.method] || ""}</td>
                  <td className="py-1 pr-3">{record.recordedBy?.name || "Hệ thống"}</td>
                  <td className="py-1">{record.reason || ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {canCollect && !open && (
        <button
          onClick={openForm}
          className="px-4 py-2 bg-amber-500 text-white rounded-md hover:bg-amber-600 flex items-center gap-2"
        >
          <FaMoneyBillWave /> Ghi nhận thu tiền
        </button>
      )}

      {canCollect && open && (
        <div className="border border-amber-300 bg-amber-50 rounded-lg p-4 space-y-3">
          <p className="text-sm">
            Khách cần trả thêm <strong>{formatCurrency(outstanding)}</strong>
            {" "}(tiền thuê {formatCurrency(rental.outstanding)}, thế chấp {formatCurrency(deposit.outstanding)}).
            Số tiền được hệ thống tính sẵn, không nhập tay.
          </p>
          <div className="flex gap-6 text-sm">
            {[["cash", "Tiền mặt"], ["transfer", "Chuyển khoản"]].map(([value, label]) => (
              <label key={value} className="flex items-center gap-2">
                <input type="radio" name="collect-method" value={value} checked={method === value} onChange={() => setMethod(value)} />
                {label}
              </label>
            ))}
          </div>
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={500}
            rows={2}
            placeholder="Ghi chú (không bắt buộc)"
            className="w-full border rounded-md p-2 text-sm"
          />
          {error && <p className="text-sm text-red-600">{error}</p>}
          <div className="flex gap-2">
            <button
              onClick={submit}
              disabled={submitting}
              className="px-4 py-2 bg-green-600 text-white rounded-md hover:bg-green-700 disabled:opacity-50"
            >
              {submitting ? "Đang ghi nhận..." : `Xác nhận đã thu ${formatCurrency(outstanding)}`}
            </button>
            <button onClick={() => setOpen(false)} disabled={submitting} className="px-4 py-2 border rounded-md hover:bg-gray-100">
              Hủy
            </button>
          </div>
        </div>
      )}

      {!canCollect && outstanding > 0 && (
        <p className="text-sm text-orange-600">
          Đơn còn thiếu {formatCurrency(outstanding)} nhưng chưa thể ghi nhận thu tiền
          {booking.needsReview ? " vì đang ở trạng thái \"Cần xử lý\"." : " ở trạng thái hiện tại."}
        </p>
      )}
      <AdminRefundPanel booking={booking} records={records} ledgerComplete={summary.ledgerComplete} onChanged={onCollected} />
    </div>
  );
};

export default BookingPaymentPanel;
