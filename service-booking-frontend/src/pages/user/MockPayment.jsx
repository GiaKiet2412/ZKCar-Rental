import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import API from '../../api/axios';

const formatVnd = (value) => `${new Intl.NumberFormat('vi-VN').format(Number(value) || 0)} ₫`;

const BANKS = [
  { code: 'NCB', name: 'Ngân hàng Quốc Dân (NCB)' },
  { code: 'VCB', name: 'Vietcombank' },
  { code: 'TCB', name: 'Techcombank' },
  { code: 'MB', name: 'MB Bank' },
  { code: 'BIDV', name: 'BIDV' },
  { code: 'ACB', name: 'ACB' },
];

// Danh sách thẻ thử hiển thị để tiện nhập nhanh. Server mới là nơi quyết định kết quả.
const TEST_CARDS = [
  { number: '9704000000000018', label: 'Thẻ hợp lệ - thanh toán thành công' },
  { number: '9704000000000026', label: 'Thẻ không đủ số dư' },
  { number: '9704000000000034', label: 'Thẻ bị khóa' },
  { number: '9704000000000042', label: 'Thẻ hết hạn' },
];

const inputClass =
  'w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-green-500';

const groupCardNumber = (value) =>
  value.replace(/\D/g, '').slice(0, 16).replace(/(\d{4})(?=\d)/g, '$1 ');

// Trang thanh toán giả lập kiểu cổng ngân hàng: chỉ xuất hiện khi backend bật PAYMENT_PROVIDER=mock.
// Không phát sinh giao dịch thật, chỉ chấp nhận số thẻ thử. Kết quả đi qua cùng luồng xử lý callback với VNPay.
export default function MockPayment() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [stage, setStage] = useState('card'); // 'card' -> 'otp'
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [form, setForm] = useState({
    bankCode: 'NCB',
    number: '',
    holderName: '',
    issueDate: '',
  });
  const [otp, setOtp] = useState('');

  const orderId = params.get('orderId');
  const bookingId = params.get('bookingId');
  const amount = params.get('amount');

  const cardPayload = () => ({
    bankCode: form.bankCode,
    number: form.number.replace(/\s/g, ''),
    holderName: form.holderName.trim().toUpperCase(),
    issueDate: form.issueDate.trim(),
  });

  const send = async (payload) => {
    setLoading(true);
    setError('');
    try {
      return await API.post('/api/payment/mock/complete', { orderId, ...payload });
    } catch (err) {
      setError(err.response?.data?.message || 'Không thể xử lý thanh toán giả lập');
      return null;
    } finally {
      setLoading(false);
    }
  };

  const goToResult = (res) => {
    const target = res?.data?.redirectUrl;
    if (typeof target === 'string' && target.startsWith('/payment/')) {
      navigate(target);
    } else {
      setError('Phản hồi không hợp lệ từ máy chủ');
    }
  };

  const submitCard = async (event) => {
    event.preventDefault();
    const res = await send({ step: 'card', card: cardPayload() });
    if (res?.data?.cardOk) {
      setStage('otp');
    }
  };

  const submitOtp = async (event) => {
    event.preventDefault();
    const res = await send({ step: 'pay', card: cardPayload(), otp });
    if (res) goToResult(res);
  };

  const cancelPayment = async () => {
    const res = await send({ step: 'cancel' });
    if (res) goToResult(res);
  };

  const fillTestCard = (number) => {
    setForm((current) => ({
      ...current,
      number: groupCardNumber(number),
      holderName: current.holderName || 'NGUYEN VAN A',
      issueDate: current.issueDate || '07/15',
    }));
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
      <div className="bg-white rounded-xl shadow-lg p-8 max-w-lg w-full">
        <div className="bg-amber-50 border border-amber-300 text-amber-800 rounded-lg p-3 text-sm mb-6">
          <strong>Cổng thanh toán giả lập.</strong> Không có tiền thật nào được thanh toán. Chỉ nhập số thẻ thử bên dưới, <strong>không nhập thẻ ngân hàng thật</strong>.
        </div>

        <h1 className="text-2xl font-bold text-gray-800 mb-4">Thanh toán qua thẻ nội địa</h1>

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

        {stage === 'card' && (
          <form onSubmit={submitCard} className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1" htmlFor="mock-bank">Ngân hàng</label>
              <select
                id="mock-bank"
                className={inputClass}
                value={form.bankCode}
                onChange={(e) => setForm({ ...form, bankCode: e.target.value })}
              >
                {BANKS.map((bank) => (
                  <option key={bank.code} value={bank.code}>{bank.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1" htmlFor="mock-number">Số thẻ</label>
              <input
                id="mock-number"
                className={inputClass}
                inputMode="numeric"
                autoComplete="off"
                placeholder="9704 0000 0000 0018"
                value={form.number}
                onChange={(e) => setForm({ ...form, number: groupCardNumber(e.target.value) })}
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1" htmlFor="mock-holder">Tên chủ thẻ</label>
              <input
                id="mock-holder"
                className={inputClass}
                autoComplete="off"
                placeholder="NGUYEN VAN A"
                value={form.holderName}
                onChange={(e) => setForm({ ...form, holderName: e.target.value })}
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1" htmlFor="mock-issue">Ngày phát hành (MM/YY)</label>
              <input
                id="mock-issue"
                className={inputClass}
                autoComplete="off"
                placeholder="07/15"
                value={form.issueDate}
                onChange={(e) => setForm({ ...form, issueDate: e.target.value })}
              />
            </div>

            <button
              type="submit"
              disabled={loading}
              className="w-full py-3 rounded-lg bg-green-600 hover:bg-green-700 text-white font-semibold disabled:opacity-50"
            >
              {loading ? 'Đang kiểm tra...' : 'Tiếp tục'}
            </button>
          </form>
        )}

        {stage === 'otp' && (
          <form onSubmit={submitOtp} className="space-y-4">
            <p className="text-sm text-gray-600">
              Nhập mã OTP để xác nhận giao dịch. Mã OTP thử: <strong className="text-gray-800">123456</strong>
            </p>
            <input
              className={inputClass}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="Nhập mã OTP"
              value={otp}
              onChange={(e) => setOtp(e.target.value.replace(/\D/g, ''))}
            />
            <button
              type="submit"
              disabled={loading}
              className="w-full py-3 rounded-lg bg-green-600 hover:bg-green-700 text-white font-semibold disabled:opacity-50"
            >
              {loading ? 'Đang xử lý...' : 'Xác nhận thanh toán'}
            </button>
            <button
              type="button"
              onClick={() => {
                setStage('card');
                setOtp('');
                setError('');
              }}
              disabled={loading}
              className="w-full py-2 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700 text-sm disabled:opacity-50"
            >
              Quay lại nhập thông tin thẻ
            </button>
          </form>
        )}

        <button
          type="button"
          onClick={cancelPayment}
          disabled={loading}
          className="w-full mt-4 py-2 rounded-lg bg-gray-200 hover:bg-gray-300 text-gray-800 text-sm font-semibold disabled:opacity-50"
        >
          Hủy thanh toán
        </button>

        {stage === 'card' && (
          <div className="mt-6 border-t pt-4">
            <h2 className="text-sm font-semibold text-gray-700 mb-2">Thẻ thử (bấm để điền nhanh)</h2>
            <ul className="space-y-1 text-sm">
              {TEST_CARDS.map((item) => (
                <li key={item.number}>
                  <button
                    type="button"
                    onClick={() => fillTestCard(item.number)}
                    className="w-full text-left px-3 py-2 rounded-lg bg-gray-50 hover:bg-gray-100"
                  >
                    <span className="font-mono text-gray-800">{groupCardNumber(item.number)}</span>
                    <span className="text-gray-500"> — {item.label}</span>
                  </button>
                </li>
              ))}
            </ul>
            <p className="text-xs text-gray-500 mt-2">Tên chủ thẻ: NGUYEN VAN A. Ngày phát hành: 07/15.</p>
          </div>
        )}
      </div>
    </div>
  );
}
