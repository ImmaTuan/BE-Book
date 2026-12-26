import { fail } from './validation.js';

const previous = { confirmed: 'pending', processing: 'confirmed', shipped: 'processing' };
const beforePickup = new Set(['ready_to_pick', 'picking']);

const inTransit = new Set(['picked', 'storing', 'transporting', 'sorting', 'delivering', 'delivery_fail', 'money_collect_delivering']);

export function isGhnSandbox() {
  return ['development', 'test', undefined, ''].includes(process.env.NODE_ENV)
    && process.env.GHN_API_URL?.replace(/\/$/, '') === 'https://dev-online-gateway.ghn.vn';
}

export function validateCorrection(order, next, reason) {
  if (previous[order.status] !== next || order.ghn_status === 'not_required'
      || (order.payment_method === 'cod' && order.payment_status !== 'unpaid')) {
    fail('Không thể điều chỉnh đơn hàng này.', 409);
  }
  if (typeof reason !== 'string' || reason.trim().length < 5 || reason.trim().length > 500)
    fail('Vui lòng nhập lý do điều chỉnh từ 5 đến 500 ký tự.');
}

export function verifyShipment(order, next, shipment, correction, configured) {
  if (order.payment_method === 'cod' && order.payment_status === 'paid' && next === 'cancelled')
    fail('Không thể hủy đơn COD đã thu tiền.', 409);
  if (order.payment_status === 'cancelled' && next !== 'cancelled')
    fail('Trạng thái vận đơn GHN không phù hợp. Hãy đồng bộ và kiểm tra lại.', 409);
  if (!order.ghn_order_code) {
    if (configured && !correction && ['shipped', 'delivered'].includes(next))
      fail('Cần tạo vận đơn GHN trước khi xác nhận giao hàng.', 409);
    return;
  }
  const status = shipment?.status;
  if (!status || (shipment.order_code && shipment.order_code !== order.ghn_order_code))
    fail('Không xác minh được vận đơn GHN. Vui lòng thử lại.', 409);
  if (correction) {
    if (!beforePickup.has(status)) fail('Chỉ được điều chỉnh trước khi GHN lấy hàng.', 409);
    return;
  }
  if (next === 'cancelled') {
    if (!beforePickup.has(status) && !['cancel', 'returned'].includes(status))
      fail('GHN chưa cho phép hủy đơn hoặc hàng chưa hoàn về.', 409);
    return;
  }
  if (status === 'delivered') return; // Allow the store to catch up one step at a time.
  // Only relax timing in sandbox. Keep the carrier status exactly as reported.
  if (isGhnSandbox() && ['shipped', 'delivered'].includes(next)
      && (beforePickup.has(status) || (inTransit.has(status) && status !== 'delivery_fail'))) return;
  if (next === 'delivered') fail('GHN chưa xác nhận giao hàng thành công.', 409);
  if (inTransit.has(status)) return;
  if (beforePickup.has(status)) {
    if (next === 'shipped') fail('GHN chưa lấy hàng. Chưa thể chuyển sang Đang giao.', 409);
    return;
  }
  fail('Trạng thái vận đơn GHN không phù hợp. Hãy đồng bộ và kiểm tra lại.', 409);
}
