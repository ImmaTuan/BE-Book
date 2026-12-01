import { fail } from './validation.js';

export const RETURN_REASONS = ['damaged', 'wrong_book', 'printing_defect', 'other'];
export const RETURN_WINDOW_DAYS = 15;

export function refundForQuantity(item, alreadyReturned, quantity) {
  const cents = Math.max(0, Math.round(Number(item.unit_price) * 100) * item.quantity
    - Math.round(Number(item.order_discount_amount || 0) * 100));
  // VND refunds use whole đồng. Round cumulative shares down so splits cannot exceed the amount paid.
  const refundAt = count => Math.floor(cents * count / item.quantity / 100);
  return refundAt(alreadyReturned + quantity) - refundAt(alreadyReturned);
}

const transitions = {
  customer: { pending: ['cancelled'], approved: ['shipped'] },
  admin: { pending: ['approved', 'rejected'], approved: ['received'], shipped: ['received'], received: ['completed'] },
};

export function checkReturnTransition(role, current, next) {
  if (!transitions[role]?.[current]?.includes(next)) {
    fail('Không thể chuyển yêu cầu đổi trả sang trạng thái này.', 409);
  }
}
