// VNPay dùng giờ Việt Nam (GMT+7) cho chuỗi yyyyMMddHHmmss, không kèm múi giờ.
const OFFSET_MS = 7 * 60 * 60 * 1000;

export const formatVnpayDate = (date) => new Date(date.getTime() + OFFSET_MS)
  .toISOString().replace(/[-:T]/g, '').slice(0, 14);

// Hạn của link thanh toán (vnp_ExpireDate). 15 phút theo code mẫu của VNPay; tài liệu không nêu giới hạn.
export const PAYMENT_LINK_TTL_MS = 15 * 60 * 1000;

const wholeSecond = (time) => new Date(Math.floor(time / 1000) * 1000);

// Chuỗi VNPay chỉ tới giây nên cả hai mốc làm tròn xuống: hạn không bao giờ vượt notAfter.
// Trả null nếu không còn đủ một giây để hạn nằm sau giờ tạo.
export const getPaymentWindow = (notAfter, now = new Date()) => {
  const createdAt = wholeSecond(now.getTime());
  const expiresAt = wholeSecond(Math.min(now.getTime() + PAYMENT_LINK_TTL_MS, notAfter?.getTime() ?? Infinity));
  return expiresAt > createdAt ? { createdAt, expiresAt } : null;
};

// Trả null nếu chuỗi không phải một thời điểm hợp lệ.
export const parseVnpayDate = (value) => {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(value || '');
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const date = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}+07:00`);
  return Number.isNaN(date.getTime()) || formatVnpayDate(date) !== value ? null : date;
};
