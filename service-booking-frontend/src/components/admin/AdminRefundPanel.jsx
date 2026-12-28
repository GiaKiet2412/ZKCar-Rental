import { useState } from "react";
import API from "../../api/axios";

const formatCurrency = (amount) => new Intl.NumberFormat("vi-VN", {
  style: "currency", currency: "VND",
}).format(amount || 0);
const formatDate = (value) => value ? new Date(value).toLocaleString("vi-VN") : "—";
const statusText = { pending: "Chờ hoàn", completed: "Đã hoàn", failed: "Hoàn thất bại", cancelled: "Đã hủy" };
const methodText = { vnpay: "VNPay", transfer: "Chuyển khoản", cash: "Tiền mặt" };
const newRequestKey = () => (
  typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `refund-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
);

const AdminRefundPanel = ({ booking, records = [], ledgerComplete = false, onChanged }) => {
  const [cause, setCause] = useState(booking.cancellation?.cause || "customer");
  const [preview, setPreview] = useState(null);
  const [previewType, setPreviewType] = useState("");
  const [reason, setReason] = useState("");
  const [notes, setNotes] = useState({});
  const [loading, setLoading] = useState(false);
  const [resolvingId, setResolvingId] = useState("");
  const [error, setError] = useState("");

  const refunds = records.filter((record) => record.type === "refund");
  const pendingRefunds = refunds.filter((record) => record.status === "pending");
  const canPreviewPolicy = ledgerComplete && booking.paymentStatus === "paid"
    && ((!booking.needsReview && ["pending", "confirmed"].includes(booking.status))
      || (booking.status === "cancelled" && Boolean(booking.cancellation?.cause)));
  const canPreviewUnapplied = ledgerComplete && Boolean(booking.needsReview);

  const requestPreview = async (type) => {
    setLoading(true);
    setError("");
    setPreview(null);
    try {
      const response = type === "unapplied"
        ? await API.get(`api/bookings/${booking._id}/unapplied-refund`)
        : await API.get(`api/bookings/${booking._id}/refund-preview?cause=${cause}`);
      setPreview(response.data.preview);
      setPreviewType(type);
      setReason("");
    } catch (err) {
      setError(err.response?.data?.message || "Không thể tính trước khoản hoàn.");
    } finally {
      setLoading(false);
    }
  };

  const executePreview = async () => {
    if (reason.trim().length < 5) {
      setError("Vui lòng nhập lý do hoàn tiền (ít nhất 5 ký tự).");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const type = previewType;
      const endpoint = type === "unapplied" ? "unapplied-refund" : "refund";
      await API.post(`api/bookings/${booking._id}/${endpoint}`, {
        ...(type === "policy" ? { cause } : {}),
        reason: reason.trim(),
        expectedRefundAmount: preview.refundAmount,
        idempotencyKey: newRequestKey(),
      });
      setPreview(null);
      setPreviewType("");
      await onChanged();
    } catch (err) {
      setError(err.response?.data?.message || "Không thể tạo lệnh hoàn tiền.");
      if (err.response?.data?.code === "amount_changed") setPreview(null);
    } finally {
      setLoading(false);
    }
  };

  const resolve = async (record, status) => {
    const note = (notes[record._id] || "").trim();
    if (status === "completed" && !note) {
      setError("Cần nhập ghi chú hoặc mã giao dịch chuyển tiền trước khi xác nhận đã hoàn.");
      return;
    }
    setResolvingId(record._id);
    setError("");
    try {
      await API.patch(`api/bookings/${booking._id}/refunds/${record._id}`, {
        status, ...(note ? { note } : {}),
      });
      setNotes((current) => ({ ...current, [record._id]: "" }));
      await onChanged();
    } catch (err) {
      setError(err.response?.data?.message || "Không thể cập nhật trạng thái hoàn tiền.");
    } finally {
      setResolvingId("");
    }
  };

  return (
    <section className="mt-5 border-t pt-4 space-y-4">
      <div>
        <h4 className="font-semibold">Quản lý hoàn tiền</h4>
        <p className="text-xs text-gray-500 mt-1">
          Các lệnh hoàn được ghi trong sổ thu chi. Hoàn tiền thuê không tự xử lý tiền thế chấp.
        </p>
      </div>

      {!ledgerComplete && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
          Đơn được thanh toán trước khi hệ thống có sổ thu chi. Không thể tự động tính và ghi nhận hoàn tiền an toàn từ dữ liệu hiện có; cần đối chiếu giao dịch gốc và xử lý thủ công.
        </p>
      )}

      {canPreviewPolicy && (
        <div className="rounded-lg border p-3 space-y-3">
          <p className="text-sm font-medium">Hoàn tiền theo chính sách hủy đơn</p>
          {booking.status !== "cancelled" && (
            <label className="block text-sm">
              Lý do
              <select
                value={cause}
                onChange={(event) => { setCause(event.target.value); setPreview(null); }}
                className="mt-1 w-full rounded border p-2"
                disabled={loading}
              >
                <option value="customer">Khách chủ động hủy</option>
                <option value="owner">Chủ xe không thể cung cấp xe</option>
                <option value="system">Lỗi hệ thống</option>
                <option value="no_show">Khách không đến nhận xe</option>
              </select>
            </label>
          )}
          <button
            type="button"
            onClick={() => requestPreview("policy")}
            disabled={loading}
            className="rounded bg-blue-600 px-3 py-2 text-sm text-white disabled:opacity-50"
          >
            {loading && previewType === "" ? "Đang tính..." : "Xem trước khoản hoàn"}
          </button>
        </div>
      )}

      {canPreviewUnapplied && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 space-y-2">
          <p className="text-sm font-medium">Khoản tiền chưa áp dụng vào đơn</p>
          <p className="text-xs text-gray-600">
            Chỉ hoàn phần tiền thuê bị trùng/đến muộn. Tiền thế chấp chưa được xử lý ở D3a và cờ Cần xử lý vẫn được giữ nguyên.
          </p>
          <button
            type="button"
            onClick={() => requestPreview("unapplied")}
            disabled={loading}
            className="rounded bg-amber-600 px-3 py-2 text-sm text-white disabled:opacity-50"
          >
            Xem trước khoản tiền cần hoàn
          </button>
        </div>
      )}

      {preview && (
        <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 space-y-2 text-sm">
          <p className="font-semibold">Xem trước — chưa thực hiện hoàn tiền</p>
          {previewType === "policy" ? (
            <>
              <p className="flex justify-between"><span>Giá trị hợp đồng thuê</span><strong>{formatCurrency(preview.rentalContractAmount)}</strong></p>
              <p className="flex justify-between"><span>Tiền thuê đã thu</span><span>{formatCurrency(preview.rentalCollected)}</span></p>
              <p className="flex justify-between"><span>Phí hủy theo chính sách</span><span>{formatCurrency(preview.policyFee)}</span></p>
              <p className="flex justify-between"><span>Tiền thế chấp đang giữ (chưa xử lý)</span><span>{formatCurrency(preview.depositHeld)}</span></p>
            </>
          ) : (
            <>
              <p className="flex justify-between"><span>Tiền thuê chưa áp dụng đã thu</span><span>{formatCurrency(preview.rentalCollected)}</span></p>
              <p className="flex justify-between"><span>Đã hoàn trước đó</span><span>{formatCurrency(preview.rentalRefunded)}</span></p>
              <p className="flex justify-between"><span>Tiền thế chấp chưa áp dụng (D4)</span><span>{formatCurrency(preview.depositUnapplied)}</span></p>
            </>
          )}
          <p className="flex justify-between border-t border-blue-200 pt-2 text-base">
            <strong>Số tiền thuê sẽ tạo lệnh hoàn</strong><strong>{formatCurrency(preview.refundAmount)}</strong>
          </p>
          <label className="block">
            Lý do / nội dung hoàn tiền
            <textarea
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              maxLength={500}
              rows={2}
              className="mt-1 w-full rounded border p-2"
              placeholder="Nhập lý do (5–500 ký tự)"
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={executePreview}
              disabled={loading || preview.refundAmount <= 0 || reason.trim().length < 5}
              className="rounded bg-green-600 px-3 py-2 text-white disabled:opacity-50"
            >
              {loading ? "Đang tạo lệnh..." : "Xác nhận tạo lệnh hoàn"}
            </button>
            <button type="button" onClick={() => setPreview(null)} disabled={loading} className="rounded border px-3 py-2">
              Đóng xem trước
            </button>
          </div>
        </div>
      )}

      {pendingRefunds.length > 0 ? (
        <div className="space-y-3">
          <p className="text-sm font-semibold">Lệnh hoàn đang chờ ({pendingRefunds.length})</p>
          {pendingRefunds.map((record) => (
            <div key={record._id} className="rounded-lg border p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="font-medium">{formatCurrency(record.amount)} · {methodText[record.method] || record.method}</span>
                <span className="rounded bg-amber-100 px-2 py-1 text-amber-800">{statusText[record.status]}</span>
              </div>
              <p className="text-xs text-gray-600">
                Khoản thu gốc: {formatCurrency(record.parentRecord?.amount)} · {methodText[record.parentRecord?.method] || record.parentRecord?.method || "—"}
                {" · "}{formatDate(record.parentRecord?.occurredAt)}
              </p>
              <p className="text-xs text-gray-600">Tạo lệnh: {formatDate(record.createdAt)} · {record.reason || "Không có ghi chú"}</p>
              <label className="block text-sm">
                Ghi chú xác nhận / mã giao dịch chuyển tiền
                <input
                  value={notes[record._id] || ""}
                  onChange={(event) => setNotes((current) => ({ ...current, [record._id]: event.target.value }))}
                  maxLength={500}
                  className="mt-1 w-full rounded border p-2"
                  placeholder="Bắt buộc khi xác nhận đã hoàn"
                  disabled={resolvingId === record._id}
                />
              </label>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => resolve(record, "completed")}
                  disabled={Boolean(resolvingId)}
                  className="rounded bg-green-600 px-3 py-2 text-sm text-white disabled:opacity-50"
                >
                  {resolvingId === record._id ? "Đang lưu..." : "Xác nhận đã chuyển"}
                </button>
                <button
                  type="button"
                  onClick={() => resolve(record, "failed")}
                  disabled={Boolean(resolvingId)}
                  className="rounded bg-red-600 px-3 py-2 text-sm text-white disabled:opacity-50"
                >
                  Đánh dấu thất bại
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-sm text-gray-500">Không có lệnh hoàn nào đang chờ xử lý.</p>
      )}

      {refunds.length > 0 && (
        <div className="space-y-1">
          <p className="text-sm font-semibold">Lịch sử hoàn tiền</p>
          {refunds.map((record) => (
            <div key={record._id} className="flex flex-wrap justify-between gap-2 border-b py-2 text-xs">
              <span>{formatDate(record.createdAt)} · {formatCurrency(record.amount)} · {statusText[record.status] || record.status}</span>
              <span>{record.resolutionNote || record.reason || "—"}</span>
            </div>
          ))}
        </div>
      )}
      {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
    </section>
  );
};

export default AdminRefundPanel;
