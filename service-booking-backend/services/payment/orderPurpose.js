import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';

// Lệnh thanh toán này là thanh toán khi đặt xe (checkout) hay trả phần còn lại (balance)?
// Chỉ dùng để chọn nội dung trang kết quả cho khách; lỗi tra cứu không được làm hỏng bước chuyển hướng
// sau một giao dịch đã xử lý xong, nên lỗi coi như thanh toán thường.
export const getOrderPurpose = async (orderId) => {
  try {
    const event = await ProviderPaymentEvent.findOne({ provider: 'vnpay', orderId }).select('purpose').lean();
    return event?.purpose === 'balance' ? 'balance' : 'checkout';
  } catch (error) {
    console.error('getOrderPurpose failed:', error.message);
    return 'checkout';
  }
};

// Phần thêm vào đường dẫn chuyển hướng của khách.
export const purposeQuery = (purpose) => (purpose === 'balance' ? '&purpose=balance' : '');
