import { parseOrderTimeFilter } from '../order-time-filter.js';
import { validateCorrection, isGhnSandbox } from '../order-status-policy.js';
import { getVnpayConfig } from '../config/vnpay.js';
import { prepareVnpayPayment } from '../services/order-vnpay.service.js';
import { paymentIp } from '../services/vnpay.service.js';
import { validatePaymentMethod } from '../order-payment.js';
import { refreshOrderDelivery } from '../services/order-delivery.service.js';
import { getGhnDeliveryDate } from '../delivery-estimate.js';
import * as orders from '../models/promotional-order.model.js';
import * as ghn from '../services/ghn.service.js';
import { fail, id, pagination } from '../validation.js';
import { sendOrderConfirmation } from '../services/email.service.js';
import { includesEbook, needsShipping, normalizeBookFormat } from '../book-formats.js';

async function sendOrderEmail(order, email) {
  if (!email) return false;
  try {
    await sendOrderConfirmation({ email, order });
    return true;
  } catch (error) {
    console.error('Order confirmation email failed for order', order.id, error.message);
    return false;
  }
}

const orderFields = [
  'recipient_name',
  'recipient_phone',
  'shipping_address',
  'to_ward_name',
  'to_province_name',
  'to_district_name',
  'is_new_to_address',
  'items',
  'order_promotion_code',
  'payment_method',
];

export function validateCreateOrder(body, requireGhnAddress, user) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('Body phải là JSON object');
  if (Object.keys(body).some((key) => !orderFields.includes(key))) {
    fail('Đơn hàng chỉ nhận thông tin người nhận, địa chỉ giao hàng, items, order_promotion_code và payment_method');
  }

  const items = validateOrderItems(body.items);
  const ships = needsShipping(items);
  requireGhnAddress = requireGhnAddress && ships;
  const paymentMethod = validatePaymentMethod(body.payment_method);
  if (includesEbook(items) && paymentMethod !== 'vnpay') fail('Đơn có Ebook hoặc Combo cần thanh toán qua VNPAY.');
  const recipientName = !ships ? user.full_name : typeof body.recipient_name === 'string' ? body.recipient_name.trim() : '';
  const recipientPhone = typeof body.recipient_phone === 'string' ? body.recipient_phone.trim() : '';
  const shippingAddress = typeof body.shipping_address === 'string' ? body.shipping_address.trim() : '';
  if (!recipientName || recipientName.length > 255) fail('recipient_name là bắt buộc, tối đa 255 ký tự');
  if ((ships && !/^\+?[0-9().\s-]{7,20}$/.test(recipientPhone)) || recipientPhone.length > 20) fail('recipient_phone không hợp lệ');
  if ((ships && !shippingAddress) || shippingAddress.length > 1024) fail('shipping_address là bắt buộc, tối đa 1024 ký tự');
  const wardName = typeof body.to_ward_name === 'string' ? body.to_ward_name.trim() : '';
  const provinceName = typeof body.to_province_name === 'string' ? body.to_province_name.trim() : '';
  const isNewAddress = body.is_new_to_address ?? true;
  const districtName = typeof body.to_district_name === 'string' ? body.to_district_name.trim() : '';
  if (wardName.length > 255) fail('to_ward_name tối đa 255 ký tự');
  if (provinceName.length > 255) fail('to_province_name tối đa 255 ký tự');
  if (districtName.length > 255) fail('to_district_name tối đa 255 ký tự');
  if (requireGhnAddress && (!wardName || wardName.length > 255)) {
    fail('to_ward_name là bắt buộc để tạo vận đơn GHN, tối đa 255 ký tự');
  }
  if (requireGhnAddress && (!provinceName || provinceName.length > 255)) {
    fail('to_province_name là bắt buộc để tạo vận đơn GHN, tối đa 255 ký tự');
  }
  if (typeof isNewAddress !== 'boolean') fail('is_new_to_address phải là boolean');
  if (requireGhnAddress && !isNewAddress && (!districtName || districtName.length > 255)) {
    fail('to_district_name là bắt buộc khi dùng địa chỉ hành chính cũ');
  }
  return {
    payment_method: paymentMethod,
    recipient_name: recipientName,
    recipient_phone: recipientPhone,
    shipping_address: shippingAddress,
    to_ward_name: wardName,
    to_province_name: provinceName,
    to_district_name: isNewAddress ? null : districtName,
    is_new_to_address: isNewAddress,
    items,
    order_promotion_code: body.order_promotion_code ? String(body.order_promotion_code).trim() : null,
  };
}

function validateOrderItems(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) {
    fail('items must contain 1 to 50 books');
  }
  const seen = new Set();
  return items.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || Object.keys(item).some((key) => !['book_id', 'quantity', 'book_format'].includes(key))) {
      fail('Each item only accepts book_id, quantity and book_format');
    }
    const bookId = id(item.book_id);
    const format = normalizeBookFormat(item.book_format);
    const key = `${bookId}:${format}`;
    if (seen.has(key)) fail('Không gửi trùng phiên bản trong cùng đơn hàng.');
    seen.add(key);
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 99) fail('quantity must be an integer from 1 to 99');
    return { book_id: bookId, quantity: item.quantity, book_format: format };
  });
}

export function validateQuoteBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some((key) => !['items', 'order_promotion_code'].includes(key))) {
    fail('Quote body only accepts items and order_promotion_code');
  }
  const items = validateOrderItems(body.items);
  const code = body.order_promotion_code == null || body.order_promotion_code === ''
    ? null : String(body.order_promotion_code).trim();
  if (code && code.length > 50) fail('order_promotion_code is too long');
  return { items, code };
}

function validateStatus(status) {
  if (!orders.ORDER_STATUSES.includes(status)) fail('Trạng thái đơn hàng không hợp lệ');
  return status;
}

export async function createOwnOrder(req, res) {
  const input = validateCreateOrder(req.body, ghn.isGhnConfigured(), req.user);
  return placeOrder(req, res, input, req.user.id, req.user.email);
}

export async function placeOrder(req, res, input, userId, email) {
  const ghnEnabled = ghn.isGhnConfigured();
  const receipt = order => userId === null
    ? { id: order.id, order_code: order.order_code, payment_status: order.payment_status }
    : order;
  if (input.payment_method === 'vnpay') {
    getVnpayConfig();
    if (needsShipping(input.items) && !ghnEnabled) fail('Cần cấu hình GHN để xác định phí giao hàng trước khi thanh toán VNPAY', 503);
  }
  let order = await orders.createOrder(userId, input);
  if (input.payment_method === 'vnpay') {
    let payment = null;
    let paymentError = null;
    try { payment = await prepareVnpayPayment(order, userId, paymentIp(req)); }
    catch (error) { paymentError = error.expose || error.status < 500 ? error.message : 'Chưa tạo được liên kết thanh toán. Vui lòng thử lại từ đơn hàng.'; }
    order = await orders.findOrder(order.id);
    const emailSent = await sendOrderEmail(order, email);
    return res.status(201).json({ message: 'Đã tạo đơn chờ thanh toán VNPAY', data: receipt(order), payment, email_sent: emailSent, ...(paymentError ? { payment_error: paymentError } : {}) });
  }
  if (ghnEnabled) {
    try {
      const shipment = await ghn.createGhnShipment(order);
      order = await orders.saveGhnShipment(order.id, shipment);
    } catch (error) {
      await orders.updateGhnStatus(order.id, 'create_failed');
      console.warn('GHN shipment creation failed', { orderId: order.id, status: error.status });
      order = await orders.findOrder(order.id);
      order.shipping_error = error.message;
    }
  } else {
    await orders.updateGhnStatus(order.id, 'not_configured');
    order = await orders.findOrder(order.id);
  }
  const emailSent = await sendOrderEmail(order, email);
  res.status(201).json({ message: 'Đặt hàng thành công', data: receipt(order), email_sent: emailSent });
}

export async function quoteOwnOrder(req, res) {
  const { items, code } = validateQuoteBody(req.body);
  const quote = await orders.quoteOrder(req.user.id, items, code);
  res.json({ data: quote });
}

function validateListFilters(query) {
  const values = {};
  const enums = {
    status: orders.ORDER_STATUSES,
    payment_status: ['unpaid', 'paid', 'cancelled', 'failed', 'expired', 'refund_required', 'review_required'],
    payment_method: ['cod', 'vnpay'],
  };
  for (const [key, allowed] of Object.entries(enums)) {
    if (query[key] === undefined || query[key] === '') continue;
    if (typeof query[key] !== 'string' || !allowed.includes(query[key])) fail('Bộ lọc ' + key + ' không hợp lệ');
    values[key === 'payment_status' ? 'paymentStatus' : key === 'payment_method' ? 'paymentMethod' : key] = query[key];
  }
  if (query.search !== undefined && (typeof query.search !== 'string' || query.search.length > 100)) fail('Từ khóa tìm mã đơn tối đa 100 ký tự');
  if (query.search?.trim()) values.search = query.search.trim();
  return values;
}

export async function listOwnOrders(req, res) {
  const page = pagination(req.query);
  const result = await orders.listOrders({ ...page, ...validateListFilters(req.query), userId: req.user.id });
  result.data = await Promise.all(result.data.map((order) => refreshOrderDelivery(order)));
  res.json(result);
}

export async function getOwnOrder(req, res) {
  const order = await orders.findCustomerOrder(id(req.params.id), req.user.id);
  if (!order) fail('Không tìm thấy đơn hàng', 404);
  res.json({ data: await refreshOrderDelivery(order) });
}

export async function listAllOrders(req, res) {
  const page = pagination(req.query);
  const time = parseOrderTimeFilter(req.query);
  const result = await orders.listOrders({ ...page, ...validateListFilters(req.query), ...time.filters });
  result.meta.time_range = time.range;
  result.meta.ghn_sandbox = isGhnSandbox();
  res.json(result);
}

export async function getOrder(req, res) {
  const order = await orders.findOrder(id(req.params.id));
  if (!order) fail('Không tìm thấy đơn hàng', 404);
  res.json({ data: order });
}

export async function changeOrderStatus(req, res) {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)
    || Object.keys(req.body).some(key => !['status','expected_status','reason'].includes(key))) {
    fail('Thông tin chuyển trạng thái không hợp lệ.');
  }
  const orderId = id(req.params.id);
  const status = validateStatus(req.body.status);
  const current = await orders.findOrder(orderId);
  if (!current) fail('Không tìm thấy đơn hàng', 404);
  const correction = Object.hasOwn(req.body, 'reason');
  if ((correction || req.body.expected_status !== undefined) && req.body.expected_status !== current.status)
    fail('Đơn hàng đã thay đổi. Vui lòng làm mới và thử lại.', 409);
  if (correction) validateCorrection(current, status, req.body.reason);
  else if (!orders.canTransitionOrderStatus(current.status, status)) {
    fail(`Không thể chuyển đơn hàng từ ${current.status} sang ${status}`, 409);
  }
  if (current.payment_method === 'vnpay') {
    if (status === 'cancelled' && ['paid', 'refund_required', 'review_required'].includes(current.payment_status)) fail('Đơn VNPAY cần xử lý hoàn tiền hoặc đối soát trước khi hủy', 409);
    if (status !== 'cancelled' && current.payment_status !== 'paid') fail('Đơn VNPAY chưa thanh toán thành công', 409);
  }
  const shipment = current.ghn_order_code ? await ghn.getGhnShipment(current.ghn_order_code) : null;
  const order = await orders.updateOrderStatus(orderId, status, {
    actorId: req.user.id, source: 'admin', expected: current, shipment,
    reason: correction ? req.body.reason.trim() : null,
  });
  res.json({ message: 'Đã cập nhật trạng thái đơn hàng', data: order });
}

export async function createShipment(req, res) {
  const order = await orders.findOrder(id(req.params.id));
  if (!order) fail('Không tìm thấy đơn hàng', 404);
  if (!order.requires_shipping) fail('Đơn chỉ có Ebook không cần vận đơn.', 409);
  if (['cancelled', 'delivered'].includes(order.status)) fail('Đơn hàng đã kết thúc, không thể tạo vận đơn', 409);
  if (!ghn.isGhnConfigured()) fail('Cần cấu hình GHN_TOKEN và GHN_SHOP_ID trước', 503);
  if (order.ghn_order_code) fail('Đơn hàng đã có mã vận đơn GHN', 409);

  try {
    const shipment = await ghn.createGhnShipment(order);
    const updated = await orders.saveGhnShipment(order.id, shipment);
    res.status(201).json({ message: 'Đã tạo vận đơn GHN', data: await refreshOrderDelivery(updated, { force: true }) });
  } catch (error) {
    await orders.updateGhnStatus(order.id, 'create_failed');
    throw error;
  }
}

export async function getShipment(req, res) {
  const order = await orders.findOrder(id(req.params.id));
  if (!order) fail('Không tìm thấy đơn hàng', 404);
  if (!order.ghn_order_code) fail('Đơn hàng chưa có mã vận đơn GHN', 404);
  if (!ghn.isGhnConfigured()) fail('Cần cấu hình GHN_TOKEN và GHN_SHOP_ID trước', 503);
  const shipment = await ghn.getGhnShipment(order.ghn_order_code);
  if (!shipment?.status) fail('GHN không trả trạng thái vận đơn hợp lệ', 502);
  await orders.updateGhnStatus(order.id, shipment.status);
  await orders.saveDeliveryEstimate(order.id, getGhnDeliveryDate(shipment));
  res.json({ data: { local_order: await orders.findOrder(order.id), shipment } });
}
