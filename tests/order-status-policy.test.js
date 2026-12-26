import test from 'node:test';
import assert from 'node:assert/strict';
import { validateCorrection, verifyShipment } from '../src/order-status-policy.js';

const order = { status: 'processing', payment_method: 'cod', payment_status: 'unpaid', ghn_order_code: 'ABC' };
const verify = (next, status, correction = false) =>
  verifyShipment(order, next, { order_code: 'ABC', status }, correction, true);

test('GHN pickup, delivery, exceptions and cancellation gates', () => {
  for (const status of ['ready_to_pick','picking']) {
    verify('processing', status);
    verify('cancelled', status);
    assert.throws(() => verify('shipped', status), { status: 409 });
  }
  for (const status of ['picked','transporting','delivering']) {
    verify('shipped', status);
    assert.throws(() => verify('delivered', status), { status: 409 });
    assert.throws(() => verify('cancelled', status), { status: 409 });
  }
  verify('delivered', 'delivered');
  for (const status of ['lost','returning','cancel','returned','unknown',null])
    assert.throws(() => verify('delivered', status), { status: 409 });
  assert.throws(() => verifyShipment(order, 'delivered', { order_code: 'WRONG', status: 'delivered' }), { status: 409 });
  assert.throws(() => verifyShipment({ ...order, ghn_order_code: null }, 'shipped', null, false, true), { status: 409 });
  assert.throws(() => verifyShipment({ ...order, payment_status: 'paid' }, 'cancelled', { status: 'ready_to_pick' }), { status: 409 });
});

test('corrections are one step back only before pickup, with no reversal of final orders', () => {
  for (const [status, next] of [['confirmed','pending'], ['processing','confirmed'], ['shipped','processing']]) {
    validateCorrection({ ...order, status }, next, 'Nhấn nhầm');
    verify(next, 'ready_to_pick', true);
    assert.throws(() => verify(next, 'picked', true), { status: 409 });
  }
  for (const status of ['cancelled','delivered','processing'])
    assert.throws(() => validateCorrection({ ...order, status }, 'pending', 'Nhấn nhầm'), { status: 409 });
  assert.throws(() => validateCorrection({ ...order, payment_status: 'paid' }, 'confirmed', 'Nhấn nhầm'), { status: 409 });
});
