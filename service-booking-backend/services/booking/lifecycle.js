// Vòng đời đơn: chỉ đi tới, do Admin xác nhận. Hủy có quy tắc riêng (cancellationRules).
const NEXT_STATUSES = {
  pending: ['confirmed'],
  confirmed: ['ongoing'],
  ongoing: ['completed'],
  completed: [],
  cancelled: []
};
// Sửa nhầm (lùi trạng thái): thao tác riêng, bắt buộc lý do và lưu lịch sử.
const CORRECTIONS = { ongoing: ['confirmed'], completed: ['ongoing', 'confirmed'] };

// Trường xác nhận bắt buộc gửi kèm: giao diện cũ tự đổi trạng thái không gửi trường này nên bị từ chối.
export const CONFIRMATION_FIELDS = { ongoing: 'confirmHandover', completed: 'confirmReturn' };

export class LifecycleError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const isAllowedTransition = (from, to) => Boolean(NEXT_STATUSES[from]?.includes(to));
export const isAllowedCorrection = (from, to) => Boolean(CORRECTIONS[from]?.includes(to));
