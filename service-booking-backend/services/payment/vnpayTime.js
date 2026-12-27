// VNPay dùng giờ Việt Nam (GMT+7) cho chuỗi yyyyMMddHHmmss, không kèm múi giờ.
const OFFSET_MS = 7 * 60 * 60 * 1000;

export const formatVnpayDate = (date) => new Date(date.getTime() + OFFSET_MS)
  .toISOString().replace(/[-:T]/g, '').slice(0, 14);

// Trả null nếu chuỗi không phải một thời điểm hợp lệ.
export const parseVnpayDate = (value) => {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(value || '');
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const date = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}+07:00`);
  return Number.isNaN(date.getTime()) || formatVnpayDate(date) !== value ? null : date;
};
