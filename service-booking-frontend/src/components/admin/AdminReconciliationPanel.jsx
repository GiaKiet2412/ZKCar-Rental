import { useCallback, useEffect, useRef, useState } from "react";
import API from "../../api/axios";
import { getReviewReasonText } from "../../utils/bookingReviewUtils";

// Đối soát của một đơn (D3c): chỉ hiển thị đánh giá của server và gửi yêu cầu đóng.
// Hoàn tiền dùng AdminRefundPanel; cờ needsReview chỉ được gỡ bởi API đóng đối soát.

const formatCurrency = (amount) => new Intl.NumberFormat("vi-VN", { style: "currency", currency: "VND" }).format(amount || 0);
const formatDate = (value) => (value ? new Date(value).toLocaleString("vi-VN") : "—");
const newRequestKey = () => (
  typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `close-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
);
const validText = (value) => value.trim().length >= 5;

const EVENT_STATUS = {
  initiated: "Chưa có kết quả",
  failed: "Báo thất bại",
  received: "Đã nhận tiền, chưa chốt vào đơn",
  reconciliation_required: "Đã nhận tiền, không áp dụng vào đơn",
};
const USE_REFUND_PANEL = "Xử lý tại mục Quản lý hoàn tiền trong phần Thu chi.";
const NO_TOOL = "Giao diện chưa có công cụ xử lý trường hợp này; cần kiểm tra dữ liệu.";
const HINTS = {
  refund_pending: USE_REFUND_PANEL,
  unapplied_rental_unrefunded: USE_REFUND_PANEL,
  policy_refund_incomplete: USE_REFUND_PANEL,
  booking_still_pending: "Đánh dấu “Hủy đơn chờ khi đóng” bên dưới nếu muốn hủy đơn này.",
  payment_processing: "Giao dịch chờ cổng thanh toán gửi lại kết quả; chưa thể xử lý thủ công.",
  deposit_unresolved: "Chưa có chức năng hoàn hoặc xử lý tiền thế chấp (D4), nên đơn chưa thể đóng.",
};
const VERIFY_CODES = ["payment_unverified", "payment_failed_unverified"];

const AdminReconciliationPanel = ({ booking, reloadSignal, getStatusText, onChanged }) => {
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [reason, setReason] = useState("");
  const [verifyReason, setVerifyReason] = useState("");
  const [verified, setVerified] = useState([]);
  const [cancelPending, setCancelPending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const loadId = useRef(0);
  const snapshot = useRef(null);
  // Gửi lại đúng nội dung (sau khi mất phản hồi) phải dùng lại mã chống gửi trùng.
  const lastRequest = useRef({ content: "", key: "" });

  const load = useCallback(async () => {
    loadId.current += 1;
    const current = loadId.current;
    setLoading(true);
    try {
      const { data } = await API.get(`api/bookings/${booking._id}/reconciliation`);
      if (current !== loadId.current) return;
      // Dữ liệu đổi thì những gì Admin đã đánh dấu không còn giá trị.
      if (snapshot.current !== data.snapshot) {
        snapshot.current = data.snapshot;
        setVerified([]);
        setCancelPending(false);
        setConfirming(false);
      }
      setDetail(data);
      setLoadError("");
    } catch (err) {
      if (current !== loadId.current) return;
      setLoadError(err.response?.data?.message || "Không thể tải thông tin đối soát.");
    }
    setLoading(false);
  }, [booking._id]);

  useEffect(() => { load(); }, [load, booking.updatedAt, reloadSignal]);

  const flagged = detail ? detail.booking.needsReview : Boolean(booking.needsReview);
  const history = detail?.history || [];
  const loadAlert = loadError && (
    <div role="alert" className="text-sm text-red-600">
      {loadError}{" "}
      <button type="button" onClick={load} className="underline">Tải lại đối soát</button>
    </div>
  );
  // Đơn chưa từng cần đối soát thì không chiếm chỗ.
  if (!flagged && !history.length && !error) return loadAlert || null;

  const conditions = detail?.assessment.conditions || [];
  const money = detail?.assessment.money;
  const unverifiedIds = conditions.filter((item) => VERIFY_CODES.includes(item.code))
    .flatMap((item) => item.details.eventIds).sort();
  // Phản ánh điều kiện pending_cancellation_unsafe của server; server vẫn là nơi quyết định.
  const cancelBlockReasons = detail?.booking.status === "pending" ? [
    detail.booking.paymentStatus === "paid" && "Đơn đang ghi nhận đã thanh toán.",
    money.rental.applied.collected > 0 && `Tiền thuê đã áp dụng vào đơn: ${formatCurrency(money.rental.applied.collected)}.`,
    money.deposit.applied.collected > 0 && `Tiền thế chấp đã áp dụng vào đơn: ${formatCurrency(money.deposit.applied.collected)}.`,
  ].filter(Boolean) : [];
  const cancelUnsafe = cancelBlockReasons.length > 0;
  const willCancel = cancelPending && !cancelUnsafe;
  const blockers = conditions.filter((item) => !item.requiresAdminVerification
    && !(willCancel && item.code === "booking_still_pending"));
  const abnormal = (detail?.events || []).filter((event) => EVENT_STATUS[event.status]);
  const needsVerification = unverifiedIds.length > 0;
  const canClose = Boolean(detail) && !loading && !loadError && !blockers.length && validText(reason)
    && (!needsVerification || (unverifiedIds.every((id) => verified.includes(id)) && validText(verifyReason)));

  const toggle = (id) => {
    setConfirming(false);
    setVerified((list) => (list.includes(id) ? list.filter((item) => item !== id) : [...list, id]));
  };

  const close = async () => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    const body = {
      reason: reason.trim(),
      snapshot: detail.snapshot,
      cancelPendingBooking: willCancel,
      ...(needsVerification ? { verification: { eventIds: unverifiedIds, reason: verifyReason.trim() } } : {}),
    };
    const content = JSON.stringify(body);
    if (lastRequest.current.content !== content) lastRequest.current = { content, key: newRequestKey() };
    try {
      const { data } = await API.post(`api/bookings/${booking._id}/reconciliation/close`,
        { ...body, idempotencyKey: lastRequest.current.key });
      let message = data.resolution?.result?.outcome === "cancelled"
        ? "Đã đóng đối soát và hủy đơn chờ." : "Đã đóng đối soát.";
      if (data.alreadyClosed) message = `Yêu cầu đã được ghi nhận từ lần gửi trước. ${message}`;
      if (data.needsReview) message += " Sau đó đơn lại phát sinh vấn đề và đang cần xử lý.";
      setReason("");
      setVerifyReason("");
      await load();
      // Cờ refund chỉ để trang cha hiện đúng thông báo này và tải lại dữ liệu.
      await onChanged({ refund: true, message, type: data.needsReview ? "error" : "success" });
    } catch (err) {
      const unknown = !err.response || err.response.status >= 500;
      const message = unknown
        ? "Chưa xác định được kết quả. Hãy xem trạng thái và lịch sử đối soát; gửi lại cùng nội dung sẽ không đóng hai lần."
        : err.response.data?.message || "Không thể đóng đối soát.";
      setError(message);
      await load();
      await onChanged({ refund: true, message, type: "error" });
    } finally {
      setConfirming(false);
      setBusy(false);
      lock.current = false;
    }
  };

  return (
    <section aria-label="Đối soát" className={`border rounded-lg p-4 space-y-4 ${flagged ? "border-red-300" : ""}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-lg font-semibold">Đối soát</h3>
        <button type="button" onClick={load} disabled={loading || busy} className="text-sm underline disabled:opacity-50">
          {loading ? "Đang tải..." : "Tải lại đối soát"}
        </button>
      </div>
      <dl className="grid grid-cols-2 gap-2 text-sm">
        <div><dt className="text-gray-600">Trạng thái đơn</dt><dd className="font-medium">{getStatusText(detail?.booking.status || booking.status)}</dd></div>
        <div><dt className="text-gray-600">Trạng thái đối soát</dt><dd className={`font-medium ${flagged ? "text-red-700" : "text-green-700"}`}>{flagged ? "Đang cần xử lý" : "Đã đóng"}</dd></div>
      </dl>
      {loadAlert}

      {flagged && detail && (
        <>
          {(money.rental.unapplied.remaining > 0 || money.deposit.unapplied.remaining > 0) && (
            <p className="text-sm">
              Còn chưa áp dụng và chưa hoàn: tiền thuê <strong>{formatCurrency(money.rental.unapplied.remaining)}</strong>, tiền thế chấp <strong>{formatCurrency(money.deposit.unapplied.remaining)}</strong>.
            </p>
          )}

          {abnormal.length > 0 && (
            <div>
              <p className="text-sm font-semibold">Giao dịch bất thường</p>
              {abnormal.map((event) => (
                <div key={event._id} className="flex flex-wrap justify-between gap-2 border-b py-2 text-xs">
                  <span>{event.orderId} · {formatDate(event.createdAt)}</span>
                  <span>{formatCurrency(event.amount)} · {EVENT_STATUS[event.status]}</span>
                  {unverifiedIds.includes(event._id) && (
                    <label className="flex w-full items-center gap-2 text-sm">
                      <input type="checkbox" checked={verified.includes(event._id)} onChange={() => toggle(event._id)} disabled={busy} />
                      Đã tra lệnh {event.orderId} trên cổng thanh toán
                    </label>
                  )}
                </div>
              ))}
            </div>
          )}

          {blockers.length > 0 ? (
            <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm">
              <p className="font-semibold text-amber-900">Chưa thể đóng đối soát</p>
              <ul className="mt-1 list-disc space-y-2 pl-5">
                {blockers.map((item) => (
                  <li key={item.code}>
                    {item.message}
                    <span className="block text-xs text-gray-700">
                      {item.code === "booking_still_pending" && cancelUnsafe
                        ? "Không thể hủy đơn tại đây (xem lý do bên dưới), nên chưa đóng được."
                        : HINTS[item.code] || NO_TOOL}
                    </span>
                    {item.code === "deposit_unresolved" && (
                      <span className="block text-xs text-gray-700">
                        Thế chấp chưa áp dụng: {formatCurrency(item.details?.unapplied)}; còn giữ sau khi đơn kết thúc: {formatCurrency(item.details?.heldAfterBookingEnded)}.
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-sm text-green-700">
              {needsVerification ? "Cần xác minh các lệnh chưa có kết quả trước khi đóng." : "Đủ điều kiện đóng đối soát."}
            </p>
          )}

          {detail.booking.status === "pending" && (
            <div className="text-sm">
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={willCancel} onChange={(event) => { setCancelPending(event.target.checked); setConfirming(false); }} disabled={busy || cancelUnsafe} />
                Hủy đơn chờ khi đóng
              </label>
              {cancelUnsafe && (
                <div className="mt-1 text-red-700">
                  <p>Không thể hủy đơn khi đóng đối soát; cần xử lý hủy và hoàn tiền riêng.</p>
                  <ul className="list-disc pl-5">
                    {cancelBlockReasons.map((text) => <li key={text}>{text}</li>)}
                  </ul>
                </div>
              )}
            </div>
          )}

          {needsVerification && (
            <label className="block text-sm">
              Kết quả xác minh với cổng thanh toán
              <textarea value={verifyReason} onChange={(event) => { setVerifyReason(event.target.value); setConfirming(false); }} maxLength={500} rows={2} disabled={busy} className="mt-1 w-full rounded border p-2" placeholder="5–500 ký tự" />
            </label>
          )}
          <label className="block text-sm">
            Lý do đóng đối soát
            <textarea value={reason} onChange={(event) => { setReason(event.target.value); setConfirming(false); }} maxLength={500} rows={2} disabled={busy} className="mt-1 w-full rounded border p-2" placeholder="5–500 ký tự" />
          </label>

          {confirming ? (
            <div role="group" aria-label="Xác nhận đóng đối soát" className="rounded-lg border-2 border-red-300 bg-red-50 p-3 space-y-2 text-sm">
              <p>{willCancel ? "Đơn sẽ bị HỦY và không thể mở lại. " : ""}Đóng đối soát không tự chuyển hay hoàn tiền.</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={close} disabled={busy || !canClose} className="rounded bg-red-600 px-3 py-2 text-white disabled:opacity-50">
                  {busy ? "Đang xử lý..." : willCancel ? "Xác nhận: hủy đơn và đóng" : "Xác nhận: đóng đối soát"}
                </button>
                <button type="button" onClick={() => setConfirming(false)} disabled={busy} className="rounded border bg-white px-3 py-2">Quay lại</button>
              </div>
            </div>
          ) : (
            <button type="button" onClick={() => setConfirming(true)} disabled={!canClose} className="rounded bg-blue-600 px-3 py-2 text-sm text-white disabled:opacity-50">
              {willCancel ? "Hủy đơn và đóng đối soát" : "Đóng đối soát"}
            </button>
          )}
        </>
      )}

      {error && <p role="alert" className="text-sm text-red-600">{error}</p>}

      {history.length > 0 && (
        <div>
          <p className="text-sm font-semibold">Lịch sử đối soát</p>
          {[...history].reverse().map((entry) => (
            <div key={`${entry.at}-${entry.snapshotToken}`} className="border-b py-2 text-xs space-y-1">
              <p className="font-medium">
                {formatDate(entry.at)}: {entry.result?.outcome === "cancelled" ? "đã đóng và hủy đơn chờ" : "đã đóng"} (mã Admin …{String(entry.by).slice(-6)})
              </p>
              <p>Vấn đề: {getReviewReasonText(entry.reviewReason)}</p>
              <p>Lý do: {entry.reason}</p>
              {entry.verification && <p>Đã xác minh {entry.verification.eventIds.length} lệnh: {entry.verification.reason}</p>}
            </div>
          ))}
        </div>
      )}
    </section>
  );
};

export default AdminReconciliationPanel;
