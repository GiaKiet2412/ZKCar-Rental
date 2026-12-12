import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import API from '../../api/axios';

const formatVnd = (value) => `${new Intl.NumberFormat('vi-VN').format(Number(value) || 0)} ₫`;

// Trang thanh toán giả lập: chỉ xuất hiện khi backend bật PAYMENT_PROVIDER=mock.
// Không phát sinh giao dịch thật; kết quả đi qua cùng luồng xử lý callback với VNPay.
export default function MockPayment() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(null);
  const [error, setError] = useState('');

  const orderId = params.get('orderId');
  const bookingId = params.get('bookingId');
  const amount = params.get('amount');

  const complete = async (result) => {
    setLoading(result);
    setError('');
    try {
      const res = await API.post('/api/payment/mock/complete', { orderId, result });
      const target = res.data?.redirectUrl;
      if (typeof target === 'string' && target.startsWith('/payment/')) {
        navigate(target);
      } else {
        setError('Phản hồi không hợp lệ từ máy chủ');
        setLoading(null);
      }
    } catch (err) {
      setError(err.response?.data?.message || 'Không thể hoàn tất thanh toán giả lập');
      setLoading(null);
    }
  };

  if (!orderId || !bookingId) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50 p-4">
        <div className="bg-white rounded-xl shadow p-8 max-w-md w-full text-center">
          <h1 className="text-xl font-bold text-gray-800 mb-2">Liên kết thanh toán không hợp lệ</h1>
          <p className="text-gray-600">Vui lòng quay lại trang đặt xe và thử thanh toán lại.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-50 p-4">
      <div className="bg-white rounded-xl shadow-lg p-8 max-w-md w-full">
        <div className="bg-amber-50 border border-amber-300 text-amber-800 rounded-lg p-3 text-sm mb-6">
          <strong>Cổng thanh toán giả lập.</strong> Không có tiền thật nào được thanh toán. Chỉ dùng để thử nghiệm luồng đặt xe.
        </div>

        <h1 className="text-2xl font-bold text-gray-800 mb-4">Thanh toán đơn đặt xe</h1>

        <dl className="space-y-2 mb-6 text-sm">
          <div className="flex justify-between">
            <dt className="text-gray-500">Mã đơn</dt>
            <dd className="font-semibold text-gray-800">#{bookingId.slice(-8).toUpperCase()}</dd>
          </div>
          <div className="flex justify-between">
            <dt className="text-gray-500">Số tiền</dt>
            <dd className="font-semibold text-green-600 text-lg">{formatVnd(amount)}</dd>
          </div>
        </dl>

        {error && (
          <div className="bg-red-50 border border-red-200 text-red-700 rounded-lg p-3 text-sm mb-4">{error}</div>
        )}

        <div className="space-y-3">
          <button
            type="button"
            onClick={() => complete('success')}
            disabled={loading !== null}
            className="w-full py-3 rounded-lg bg-green-600 hover:bg-green-700 text-white font-semibold disabled:opacity-50"
          >
            {loading === 'success' ? 'Đang xử lý...' : 'Thanh toán thành công'}
          </button>
          <button
            type="button"
            onClick={() => complete('failed')}
            disabled={loading !== null}
            className="w-full py-3 rounded-lg bg-red-500 hover:bg-red-600 text-white font-semibold disabled:opacity-50"
          >
            {loading === 'failed' ? 'Đang xử lý...' : 'Thanh toán thất bại'}
          </button>
          <button
            type="button"
            onClick={() => complete('cancel')}
            disabled={loading !== null}
            className="w-full py-3 rounded-lg bg-gray-200 hover:bg-gray-300 text-gray-800 font-semibold disabled:opacity-50"
          >
            {loading === 'cancel' ? 'Đang xử lý...' : 'Hủy thanh toán'}
          </button>
        </div>
      </div>
    </div>
  );
}
