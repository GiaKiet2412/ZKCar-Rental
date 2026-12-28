import { useRef, useState } from "react";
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
// Không có phản hồi hoặc lỗi máy chủ: không biết yêu cầu đã được thực hiện hay chưa.
const isUnknownResult = (err) => !err.response || err.response.status >= 500;

const Row = ({ label, value }) => (
  <p className="flex justify-between gap-3"><span>{label}</span><span className="text-right">{value}</span></p>
);

const ConfirmBox = ({ children, confirmLabel, onConfirm, onCancel, busy }) => (
  <div role="group" aria-label="Xác nhận thao tác" className="rounded-lg border-2 border-red-300 bg-red-50 p-3 space-y-2 text-sm">
    {children}
    <div className="flex flex-wrap gap-2">
      <button type="button" onClick={onConfirm} disabled={busy} className="rounded bg-red-600 px-3 py-2 text-white disabled:opacity-50">
        {busy ? "Đang xử lý..." : confirmLabel}
      </button>
      <button type="button" onClick={onCancel} disabled={busy} className="rounded border bg-white px-3 py-2">Quay lại</button>
    </div>
  </div>
);

const AdminRefundPanel = ({ booking, records = [], ledgerComplete = false, onChanged }) => {
  const [cause, setCause] = useState(booking.cancellation?.cause || "customer");
  // Một lần xem trước = một mã chống gửi trùng. Gửi lại sau khi mất phản hồi phải dùng đúng mã đó.
  const [preview, setPreview] = useState(null);
  const [reason, setReason] = useState("");
  const [notes, setNotes] = useState({});
  const [confirming, setConfirming] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);

  const refunds = records.filter((record) => record.type === "refund");
  const pendingRefunds = refunds.filter((record) => record.status === "pending");
  const canPreviewPolicy = ledgerComplete && booking.paymentStatus === "paid"
    && ((!booking.needsReview && ["pending", "confirmed"].includes(booking.status))
      || (booking.status === "cancelled" && Boolean(booking.cancellation?.cause)));
  // Khoản trả trùng / đến muộn được hoàn kể cả khi đơn chưa có sổ đầy đủ; server tự kiểm tra còn gì để hoàn.
  const canPreviewUnapplied = Boolean(booking.needsReview);
  const paidBeforeLedger = !ledgerComplete && (booking.paymentStatus === "paid" || Boolean(booking.paidAt));

  const run = async (task) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      await task();
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  const reload = async (message, type = "success") => {
    await onChanged({ refund: true, message, type });
  };

  const closePreview = () => { setPreview(null); setConfirming(null); };

  const requestPreview = (type) => run(async () => {
    closePreview();
    try {
      const response = type === "unapplied"
        ? await API.get(`api/bookings/${booking._id}/unapplied-refund`)
        : await API.get(`api/bookings/${booking._id}/refund-preview?cause=${cause}`);
      setPreview({
        type, cause, data: response.data.preview, key: newRequestKey(),
        cancelsBooking: type === "policy" && booking.status !== "cancelled",
      });
      setReason("");
    } catch (err) {
      setError(err.response?.data?.message || "Không thể tính trước khoản hoàn.");
    }
  });

  const executePreview = () => run(async () => {
    const { type, data, key, cancelsBooking } = preview;
    try {
      const response = await API.post(`api/bookings/${booking._id}/${type === "unapplied" ? "unapplied-refund" : "refund"}`, {
        ...(type === "policy" ? { cause: preview.cause } : {}),
        reason: reason.trim(),
        expectedRefundAmount: data.refundAmount,
        idempotencyKey: key,
      });
      const { alreadyExecuted, refunds: rows = [] } = response.data;
      const amount = formatCurrency(data.refundAmount);
      let message;
      if (data.refundAmount === 0) message = "Đã hủy đơn, không hoàn tiền.";
      else if (rows.some((row) => row.status === "pending")) message = `Đã tạo lệnh hoàn ${amount}, đang chờ chuyển tiền.`;
      else message = `Đã hoàn ${amount} qua cổng giả lập.`;
      if (cancelsBooking && data.refundAmount > 0) message += " Đơn đã được hủy.";
      if (alreadyExecuted) message = `Yêu cầu đã được ghi nhận từ lần gửi trước. ${message}`;
      closePreview();
      await reload(message);
    } catch (err) {
      setConfirming(null);
      if (isUnknownResult(err)) {
        const message = "Chưa xác định được kết quả. Hãy kiểm tra lịch sử hoàn tiền; gửi lại từ phần xem trước này không hoàn hai lần.";
        setError(message);
        await reload(message, "error");
        return;
      }
      const message = err.response.data?.message || "Không thể thực hiện hoàn tiền.";
      closePreview();
      setError(message);
      await reload(message, "error");
    }
  });

  const askResolve = (record, status) => {
    if (status === "completed" && !(notes[record._id] || "").trim()) {
      setError("Cần nhập ghi chú hoặc mã giao dịch chuyển tiền trước khi xác nhận đã hoàn.");
      return;
    }
    setError("");
    setConfirming({ kind: "resolve", record, status });
  };

  const resolve = ({ record, status }) => run(async () => {
    const note = (notes[record._id] || "").trim();
    try {
      await API.patch(`api/bookings/${booking._id}/refunds/${record._id}`, {
        status, ...(note ? { note } : {}),
      });
      setConfirming(null);
      setNotes((current) => ({ ...current, [record._id]: "" }));
      await reload(status === "completed"
        ? `Đã xác nhận chuyển ${formatCurrency(record.amount)}.`
        : "Đã đánh dấu lệnh hoàn thất bại. Số tiền này có thể được hoàn lại bằng lệnh mới.");
    } catch (err) {
      setConfirming(null);
      const message = isUnknownResult(err)
        ? "Chưa xác định được kết quả. Hãy kiểm tra trạng thái lệnh hoàn trước khi thử lại."
        : err.response.data?.message || "Không thể cập nhật trạng thái hoàn tiền.";
      setError(message);
      await reload(message, "error");
    }
  });

  const data = preview?.data;
  const isPolicy = preview?.type === "policy";
  const cancelOnly = Boolean(preview?.cancelsBooking) && data?.refundAmount === 0;
  const canSubmit = data && (data.refundAmount > 0 || cancelOnly) && reason.trim().length >= 5;
  const executeLabel = cancelOnly ? "Hủy đơn, không hoàn tiền"
    : preview?.cancelsBooking ? "Hủy đơn và hoàn tiền" : "Tạo lệnh hoàn";

  return (
    <section className="mt-5 border-t pt-4 space-y-4">
      <div>
        <h4 className="font-semibold">Quản lý hoàn tiền</h4>
        <p className="text-xs text-gray-500 mt-1">
          Các lệnh hoàn được ghi trong sổ thu chi. Hoàn tiền thuê không tự xử lý tiền thế chấp.
        </p>
      </div>

      {paidBeforeLedger && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
          Đơn được thanh toán trước khi có sổ thu chi nên không tính được tiền hoàn theo chính sách cho khoản thanh toán gốc. Khoản trả trùng hoặc đến muộn (nếu có) vẫn hoàn được tại đây.
        </p>
      )}

      {canPreviewPolicy && (
        <div className="rounded-lg border p-3 space-y-3">
          <p className="text-sm font-medium">Hoàn tiền theo chính sách hủy đơn</p>
          {booking.status !== "cancelled" && (
            <label className="block text-sm">
              Lý do hủy
              <select
                value={cause}
                onChange={(event) => { setCause(event.target.value); closePreview(); }}
                className="mt-1 w-full rounded border p-2"
                disabled={busy}
              >
                <option value="customer">Khách chủ động hủy</option>
                <option value="owner">Chủ xe không thể cung cấp xe</option>
                <option value="system">Lỗi hệ thống</option>
                <option value="no_show">Khách không đến nhận xe</option>
              </select>
            </label>
          )}
          <button type="button" onClick={() => requestPreview("policy")} disabled={busy} className="rounded bg-blue-600 px-3 py-2 text-sm text-white disabled:opacity-50">
            Xem trước khoản hoàn
          </button>
        </div>
      )}

      {canPreviewUnapplied && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 space-y-2">
          <p className="text-sm font-medium">Khoản tiền chưa áp dụng vào đơn</p>
          <p className="text-xs text-gray-600">
            Chỉ hoàn phần tiền thuê bị trùng/đến muộn. Tiền thế chấp chưa được xử lý và cờ Cần xử lý vẫn được giữ nguyên.
          </p>
          <button type="button" onClick={() => requestPreview("unapplied")} disabled={busy} className="rounded bg-amber-600 px-3 py-2 text-sm text-white disabled:opacity-50">
            Xem trước khoản tiền cần hoàn
          </button>
        </div>
      )}

      {preview && (
        <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 space-y-2 text-sm">
          <p className="font-semibold">Xem trước — chưa thực hiện</p>
          {isPolicy ? (
            <>
              <Row label="Giá trị hợp đồng thuê" value={formatCurrency(data.rentalContractAmount)} />
              <Row label="Tiền thuê đã thu" value={formatCurrency(data.rentalCollected)} />
              <Row label="Đã hoàn hoặc đang chờ hoàn" value={formatCurrency(data.rentalRefunded)} />
              <Row label={`Phí hủy theo chính sách (${data.feePercent ?? 0}%)`} value={formatCurrency(data.policyFee)} />
              <Row label="Tiền thế chấp đang giữ (chưa xử lý)" value={formatCurrency(data.depositHeld)} />
            </>
          ) : (
            <>
              <Row label="Tiền thuê chưa áp dụng đã thu" value={formatCurrency(data.rentalCollected)} />
              <Row label="Đã hoàn hoặc đang chờ hoàn" value={formatCurrency(data.rentalRefunded)} />
              <Row label="Tiền thế chấp chưa áp dụng (chưa xử lý)" value={formatCurrency(data.depositUnapplied)} />
            </>
          )}
          {data.allocations?.length > 0 && (
            <div className="rounded border border-blue-200 bg-white p-2">
              <p className="font-medium">Hoàn vào khoản thu gốc</p>
              {data.allocations.map((item) => (
                <p key={item.recordId} className="flex flex-wrap justify-between gap-2 text-xs">
                  <span>{methodText[item.method] || item.method || "—"} · {formatDate(item.paidAt)} · đã thu {formatCurrency(item.paidAmount)}</span>
                  <span>hoàn {formatCurrency(item.refundAmount)}</span>
                </p>
              ))}
            </div>
          )}
          <p className="flex justify-between border-t border-blue-200 pt-2 text-base">
            <strong>Số tiền thuê sẽ hoàn</strong><strong>{formatCurrency(data.refundAmount)}</strong>
          </p>
          <label className="block">
            Lý do / nội dung
            <textarea
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              maxLength={500}
              rows={2}
              className="mt-1 w-full rounded border p-2"
              placeholder="Nhập lý do (5–500 ký tự)"
              disabled={busy}
            />
          </label>
          {confirming?.kind === "execute" ? (
            <ConfirmBox confirmLabel={`Xác nhận: ${executeLabel}`} onConfirm={executePreview} onCancel={() => setConfirming(null)} busy={busy}>
              <p>Số tiền hoàn: <strong>{formatCurrency(data.refundAmount)}</strong>.</p>
              {preview.cancelsBooking && <p className="font-semibold text-red-700">Thao tác này sẽ HỦY đơn đặt xe và không thể mở lại.</p>}
            </ConfirmBox>
          ) : (
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => setConfirming({ kind: "execute" })} disabled={busy || !canSubmit} className="rounded bg-green-600 px-3 py-2 text-white disabled:opacity-50">
                {executeLabel}
              </button>
              <button type="button" onClick={closePreview} disabled={busy} className="rounded border px-3 py-2">Đóng xem trước</button>
            </div>
          )}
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
                  disabled={busy}
                />
              </label>
              {confirming?.kind === "resolve" && confirming.record._id === record._id ? (
                <ConfirmBox
                  confirmLabel={confirming.status === "completed" ? "Xác nhận: đã chuyển tiền" : "Xác nhận: thất bại"}
                  onConfirm={() => resolve(confirming)}
                  onCancel={() => setConfirming(null)}
                  busy={busy}
                >
                  <p>
                    {confirming.status === "completed"
                      ? `Bạn đã thực sự chuyển ${formatCurrency(record.amount)} cho khách?`
                      : `Đánh dấu lệnh hoàn ${formatCurrency(record.amount)} là thất bại?`}
                    {" "}Không thể hoàn tác.
                  </p>
                </ConfirmBox>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <button type="button" onClick={() => askResolve(record, "completed")} disabled={busy} className="rounded bg-green-600 px-3 py-2 text-sm text-white disabled:opacity-50">
                    Xác nhận đã chuyển
                  </button>
                  <button type="button" onClick={() => askResolve(record, "failed")} disabled={busy} className="rounded bg-red-600 px-3 py-2 text-sm text-white disabled:opacity-50">
                    Đánh dấu thất bại
                  </button>
                </div>
              )}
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
