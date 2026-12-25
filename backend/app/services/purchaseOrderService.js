import { getClient } from '../utils/database.js';
import { auditLogger } from '../utils/auditLogger.js';
import { log } from '../utils/logger.js';
import { AccountingService } from './accountingService.js';
import { InventoryAccountingService } from './inventoryAccountingService.js';
import { WalletService } from './walletService.js';

// STEPP1-APPLIED
export class PurchaseOrderError extends Error {
  constructor(code, message, status = 422) {
    super(message);
    this.name = 'PurchaseOrderError';
    this.code = code;
    this.status = status;
  }
}
const PO_PAYMENT_METHODS = { cash: 'cash', bank: 'bank_transfer', mobile_money: 'mobile_money' };
const PO_PAYABLE_ACCOUNT = '2100';
const toCents = (value) => Math.round(Number(value) * 100);
const fromCents = (cents) => (cents / 100).toFixed(2);

// Runs fn in its own transaction, or inside the caller's through a savepoint
async function inTransaction(sharedClient, name, fn) {
  const client = sharedClient || await getClient();
  try {
    await client.query(sharedClient ? `SAVEPOINT ${name}` : 'BEGIN');
    try {
      const result = await fn(client);
      await client.query(sharedClient ? `RELEASE SAVEPOINT ${name}` : 'COMMIT');
      return result;
    } catch (error) {
      await client.query(sharedClient ? `ROLLBACK TO SAVEPOINT ${name}` : 'ROLLBACK');
      throw error;
    }
  } finally {
    if (!sharedClient) client.release();
  }
}

// STEPP2-APPLIED
const PO_INVENTORY_ACCOUNT = '1300';
// Value of the first `quantity` units of a line; a full line is exactly its total_cost
const receivedCents = (item, quantity) =>
  quantity >= item.quantity ? toCents(item.total_cost) : quantity * toCents(item.unit_cost);

async function lockOrder(client, businessId, orderId) {
  const found = await client.query(
    'SELECT * FROM purchase_orders WHERE id = $1 AND business_id = $2 FOR UPDATE', [orderId, businessId]);
  if (!found.rows[0]) throw new PurchaseOrderError('PO_NOT_FOUND', 'Purchase order not found', 404);
  return found.rows[0];
}

async function lockItems(client, businessId, orderId) {
  const found = await client.query(
    `SELECT * FROM purchase_order_items WHERE purchase_order_id = $1 AND business_id = $2
      ORDER BY inventory_item_id, id FOR UPDATE`, [orderId, businessId]);
  return found.rows.map((i) => ({ ...i, received_quantity: i.received_quantity || 0 }));
}

async function postPurchaseEntry(client, userId, e) {
  const amount = fromCents(e.cents);
  const journal = await AccountingService.createJournalEntry({
    business_id: e.businessId,
    description: e.description,
    reference_type: e.referenceType,
    reference_id: e.referenceId,
    lines: [
      { account_code: e.debit, line_type: 'debit', amount, description: e.description },
      { account_code: e.credit, line_type: 'credit', amount, description: e.description }
    ]
  }, userId, client);
  return journal.journal_entry.id;
}

// After commit only: the sync opens its own transaction
async function syncProducts(items, userId) {
  for (const item of items) {
    try {
      await InventoryAccountingService.syncInventoryToProduct(item.inventory_item_id, userId);
    } catch (error) {
      log.warn('Failed to sync inventory to product:', error);
    }
  }
}

export class PurchaseOrderService {
  /**
   * Next PO number for this business. The lock is held until the transaction ends.
   */
  static async generatePONumber(businessId, client) {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`po_number:${businessId}`]);
    const business = await client.query('SELECT name FROM businesses WHERE id = $1', [businessId]);
    const prefix = (business.rows[0]?.name || '').replace(/[^A-Za-z0-9]/g, '').substring(0, 3).toUpperCase() || 'PO';
    const sequence = await client.query(
      `SELECT COALESCE(MAX(CAST(SUBSTRING(po_number FROM '[0-9]+$') AS INTEGER)), 0) + 1 AS next
         FROM purchase_orders
        WHERE business_id = $1 AND po_number ~ ('^' || $2 || '-[0-9]+$')`,
      [businessId, prefix]
    );
    return `${prefix}-${String(sequence.rows[0].next).padStart(6, '0')}`;
  }

  /**
   * Create a new purchase order. Line totals are computed here, not taken from the client.
   */
  static async createPurchaseOrder(businessId, orderData, userId, sharedClient = null) {
    const order = await inTransaction(sharedClient, 'create_po', async (client) => {
      const supplier = await client.query(
        'SELECT id FROM suppliers WHERE id = $1 AND business_id = $2', [orderData.supplier_id, businessId]);
      if (supplier.rows.length === 0) {
        throw new PurchaseOrderError('SUPPLIER_NOT_FOUND', 'Supplier not found', 404);
      }

      let totalCents = 0;
      const lines = [];
      for (const item of orderData.items) {
        const lineCents = Number(item.quantity) * toCents(item.unit_cost);
        if (item.total_cost !== undefined && toCents(item.total_cost) !== lineCents) {
          throw new PurchaseOrderError('PO_LINE_TOTAL_MISMATCH',
            `Line "${item.item_name}": total_cost must be ${fromCents(lineCents)}`);
        }
        for (const [field, table] of [['inventory_item_id', 'inventory_items'], ['product_id', 'products']]) {
          if (!item[field]) continue;
          const found = await client.query(
            `SELECT 1 FROM ${table} WHERE id = $1 AND business_id = $2`, [item[field], businessId]);
          if (found.rows.length === 0) {
            throw new PurchaseOrderError('PO_ITEM_NOT_FOUND', `Line "${item.item_name}": unknown ${field}`, 404);
          }
        }
        totalCents += lineCents;
        lines.push({ ...item, total_cost: fromCents(lineCents) });
      }

      const poNumber = await this.generatePONumber(businessId, client);
      const inserted = await client.query(
        `INSERT INTO purchase_orders (
          business_id, supplier_id, po_number, order_date,
          expected_delivery_date, total_amount, notes, created_by
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [businessId, orderData.supplier_id, poNumber, orderData.order_date,
          orderData.expected_delivery_date || null, fromCents(totalCents), orderData.notes || '', userId]
      );
      const created = inserted.rows[0];
      for (const item of lines) {
        await client.query(
          `INSERT INTO purchase_order_items (
            business_id, purchase_order_id, product_id, inventory_item_id,
            item_name, quantity, unit_cost, total_cost
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [businessId, created.id, item.product_id || null, item.inventory_item_id || null,
            item.item_name, item.quantity, item.unit_cost, item.total_cost]
        );
      }
      return created;
    });

    await auditLogger.logAction({
      businessId, userId, action: 'purchase_order.created', resourceType: 'purchase_order', resourceId: order.id,
      newValues: { po_number: order.po_number, supplier_id: order.supplier_id, total_amount: order.total_amount }
    });
    return sharedClient ? order : this.getPurchaseOrderById(businessId, order.id);
  }

  /**
   * Get all purchase orders with optional filters
   */
  static async getPurchaseOrders(businessId, filters = {}) {
    const client = await getClient();

    try {
      let queryStr = `
        SELECT
          po.*,
          s.name as supplier_name,
          s.contact_person as supplier_contact,
          COUNT(poi.id) as item_count,
          SUM(poi.received_quantity) as total_received
        FROM purchase_orders po
        LEFT JOIN suppliers s ON po.supplier_id = s.id
        LEFT JOIN purchase_order_items poi ON po.id = poi.purchase_order_id
        WHERE po.business_id = $1
      `;
      const params = [businessId];
      let paramCount = 1;

      if (filters.supplier_id) {
        paramCount++;
        queryStr += ` AND po.supplier_id = $${paramCount}`;
        params.push(filters.supplier_id);
      }

      if (filters.status) {
        paramCount++;
        queryStr += ` AND po.status = $${paramCount}`;
        params.push(filters.status);
      }

      if (filters.payment_status) {
        paramCount++;
        queryStr += ` AND po.payment_status = $${paramCount}`;
        params.push(filters.payment_status);
      }

      if (filters.start_date && filters.end_date) {
        paramCount++;
        queryStr += ` AND po.order_date BETWEEN $${paramCount}`;
        params.push(filters.start_date);

        paramCount++;
        queryStr += ` AND $${paramCount}`;
        params.push(filters.end_date);
      }

      queryStr += ' GROUP BY po.id, s.name, s.contact_person ORDER BY po.order_date DESC';

      if (filters.page && filters.limit) {
        const offset = (filters.page - 1) * filters.limit;
        paramCount++;
        queryStr += ` LIMIT $${paramCount}`;
        params.push(filters.limit);

        paramCount++;
        queryStr += ` OFFSET $${paramCount}`;
        params.push(offset);
      }

      const result = await client.query(queryStr, params);
      return result.rows;
    } catch (error) {
      log.error('Purchase orders query failed:', error);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Get purchase order by ID with items
   */
  static async getPurchaseOrderById(businessId, orderId) {
    const client = await getClient();

    try {
      // Get order details
      const orderQuery = `
        SELECT
          po.*,
          s.name as supplier_name,
          s.contact_person as supplier_contact,
          s.email as supplier_email,
          s.phone as supplier_phone
        FROM purchase_orders po
        LEFT JOIN suppliers s ON po.supplier_id = s.id
        WHERE po.business_id = $1 AND po.id = $2
      `;

      const orderResult = await client.query(orderQuery, [businessId, orderId]);

      if (orderResult.rows.length === 0) {
        throw new Error('Purchase order not found or access denied');
      }

      const purchaseOrder = orderResult.rows[0];

      // Get order items
      const itemsQuery = `
        SELECT
          poi.*,
          p.name as product_name,
          ii.name as inventory_item_name
        FROM purchase_order_items poi
        LEFT JOIN products p ON poi.product_id = p.id
        LEFT JOIN inventory_items ii ON poi.inventory_item_id = ii.id
        WHERE poi.business_id = $1 AND poi.purchase_order_id = $2
        ORDER BY poi.created_at
      `;

      const itemsResult = await client.query(itemsQuery, [businessId, orderId]);
      purchaseOrder.items = itemsResult.rows;

      return purchaseOrder;
    } catch (error) {
      log.error('Purchase order query failed:', error);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Approve purchase order
   */
  static async approvePurchaseOrder(businessId, orderId, userId) {
    const client = await getClient();

    try {
      await client.query('BEGIN');

      // Check if order exists and is in draft/sent status
      const orderCheck = await client.query(
        `SELECT status FROM purchase_orders
         WHERE id = $1 AND business_id = $2`,
        [orderId, businessId]
      );

      if (orderCheck.rows.length === 0) {
        throw new Error('Purchase order not found or access denied');
      }

      const currentStatus = orderCheck.rows[0].status;
      if (!['draft', 'sent'].includes(currentStatus)) {
        throw new Error(`Cannot approve order in ${currentStatus} status`);
      }

      // Update order status
      const result = await client.query(
        `UPDATE purchase_orders
         SET status = 'confirmed',
             approved_by = $1,
             approved_at = NOW(),
             updated_at = NOW()
         WHERE id = $2 AND business_id = $3
         RETURNING *`,
        [userId, orderId, businessId]
      );

      const updatedOrder = result.rows[0];

      await auditLogger.logAction({
        businessId,
        userId,
        action: 'purchase_order.approved',
        resourceType: 'purchase_order',
        resourceId: orderId,
        newValues: { status: 'confirmed' }
      });

      await client.query('COMMIT');

      // Get complete order with items
      return await this.getPurchaseOrderById(businessId, orderId);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Receive all or part of an order. Each delivery is its own receipt and journal entry.
   */
  static async receivePurchaseOrder(businessId, orderId, userId, data = {}, sharedClient = null) {
    const result = await inTransaction(sharedClient, 'receive_po', async (client) => {
      const order = await lockOrder(client, businessId, orderId);
      const key = data.idempotency_key || null;
      if (key) {
        const earlier = await client.query(
          'SELECT * FROM purchase_order_receipts WHERE business_id = $1 AND idempotency_key = $2', [businessId, key]);
        if (earlier.rows[0]) {
          if (earlier.rows[0].purchase_order_id !== order.id) {
            throw new PurchaseOrderError('IDEMPOTENCY_KEY_REUSED', 'This idempotency key was used for another order', 409);
          }
          return { order, receipt: earlier.rows[0], items: [], idempotent_replay: true };
        }
      }
      if (!['confirmed', 'partially_received'].includes(order.status)) {
        throw new PurchaseOrderError('PO_NOT_RECEIVABLE', `Cannot receive an order in ${order.status} status`, 409);
      }

      const items = await lockItems(client, businessId, orderId);
      const wanted = new Map();
      for (const entry of data.items || []) {
        const item = items.find((i) => i.id === entry.item_id);
        if (!item || wanted.has(item.id)) {
          throw new PurchaseOrderError('PO_ITEM_NOT_ON_ORDER', 'Each line must be on this order and listed once');
        }
        wanted.set(item.id, Number(entry.quantity));
      }
      if (!data.items) {
        for (const item of items) {
          const left = item.quantity - item.received_quantity;
          if (left > 0) wanted.set(item.id, left);
        }
      }
      if (wanted.size === 0) throw new PurchaseOrderError('PO_NOTHING_TO_RECEIVE', 'There is nothing to receive');

      let totalCents = 0;
      const lines = [];
      for (const item of items.filter((i) => wanted.has(i.id))) {
        const quantity = wanted.get(item.id);
        const after = item.received_quantity + quantity;
        if (!Number.isInteger(quantity) || quantity < 1 || after > item.quantity) {
          throw new PurchaseOrderError('PO_OVER_RECEIPT',
            `"${item.item_name}": only ${item.quantity - item.received_quantity} left to receive`);
        }
        if (!item.inventory_item_id) {
          throw new PurchaseOrderError('PO_ITEM_UNTRACKED', `"${item.item_name}" is not linked to an inventory item`);
        }
        const cents = receivedCents(item, after) - receivedCents(item, item.received_quantity);
        if (cents < 0) throw new PurchaseOrderError('PO_LINE_TOTAL_MISMATCH', `"${item.item_name}" has inconsistent totals`);
        totalCents += cents;
        lines.push({ item, quantity, after, cents });
      }

      const receiptId = (await client.query('SELECT gen_random_uuid() AS id')).rows[0].id;
      const journalId = totalCents === 0 ? null : await postPurchaseEntry(client, userId, {
        businessId, order, referenceType: 'purchase_receipt', referenceId: receiptId, cents: totalCents,
        debit: PO_INVENTORY_ACCOUNT, credit: PO_PAYABLE_ACCOUNT, description: `Goods received: PO ${order.po_number}`
      });
      const receipt = (await client.query(
        `INSERT INTO purchase_order_receipts
           (id, business_id, purchase_order_id, amount, journal_entry_id, idempotency_key, received_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [receiptId, businessId, order.id, fromCents(totalCents), journalId, key, userId])).rows[0];

      for (const { item, quantity, after, cents } of lines) {
        // Weighted average cost, worked out from the stock held before this receipt
        const costed = await client.query(
          `UPDATE inventory_items
              SET cost_price = ROUND((GREATEST(COALESCE(current_stock, 0), 0) * cost_price + $2::numeric)
                               / (GREATEST(COALESCE(current_stock, 0), 0) + $3::numeric), 2),
                  updated_at = NOW()
            WHERE id = $1 AND business_id = $4`,
          [item.inventory_item_id, fromCents(cents), quantity, businessId]);
        if (costed.rowCount !== 1) {
          throw new PurchaseOrderError('PO_ITEM_NOT_FOUND', `"${item.item_name}": inventory item not found`, 404);
        }
        await client.query('SELECT update_inventory_stock($1, $2, $3)', [item.inventory_item_id, quantity, 'purchase']);
        await client.query(
          `INSERT INTO inventory_transactions (business_id, inventory_item_id, transaction_type, quantity,
             unit_cost, reference_type, reference_id, journal_entry_id, notes, created_by)
           VALUES ($1, $2, 'purchase', $3, $4, 'purchase_order', $5, $6, $7, $8)`,
          [businessId, item.inventory_item_id, quantity, (cents / 100 / quantity).toFixed(4), order.id, journalId,
            `PO ${order.po_number} receipt`, userId]);
        await client.query('UPDATE purchase_order_items SET received_quantity = $1 WHERE id = $2', [after, item.id]);
        item.received_quantity = after;
      }

      const status = items.every((i) => i.received_quantity >= i.quantity) ? 'received' : 'partially_received';
      const updated = (await client.query(
        'UPDATE purchase_orders SET status = $1, updated_at = NOW() WHERE id = $2 AND business_id = $3 RETURNING *',
        [status, order.id, businessId])).rows[0];
      return { order: updated, receipt, items: lines.map((l) => l.item), idempotent_replay: false };
    });

    if (!result.idempotent_replay) {
      await auditLogger.logAction({
        businessId, userId, action: 'purchase_order.received', resourceType: 'purchase_order', resourceId: orderId,
        newValues: { status: result.order.status, amount: result.receipt.amount }
      });
    }
    if (sharedClient) return result;
    await syncProducts(result.items, userId);
    return { ...await this.getPurchaseOrderById(businessId, orderId), receipt: result.receipt };
  }

  /**
   * Cancel an unpaid order. Anything already received is taken back out of stock and reversed.
   */
  static async cancelPurchaseOrder(businessId, orderId, userId, reason = null, sharedClient = null) {
    const result = await inTransaction(sharedClient, 'cancel_po', async (client) => {
      const order = await lockOrder(client, businessId, orderId);
      if (order.status === 'cancelled') {
        throw new PurchaseOrderError('PO_ALREADY_CANCELLED', 'This order is already cancelled', 409);
      }
      const paid = await client.query(
        `SELECT 1 FROM vendor_payments
          WHERE business_id = $1 AND purchase_order_id = $2 AND reconciliation_status <> 'void'`,
        [businessId, order.id]);
      if (paid.rows.length > 0 || toCents(order.paid_amount || 0) > 0) {
        throw new PurchaseOrderError('PO_HAS_PAYMENTS', 'A paid order cannot be cancelled. It needs a supplier refund.', 409);
      }

      const items = await lockItems(client, businessId, orderId);
      const received = items.filter((i) => i.received_quantity > 0);
      const totalCents = received.reduce((sum, i) => sum + receivedCents(i, i.received_quantity), 0);
      const journalId = totalCents === 0 ? null : await postPurchaseEntry(client, userId, {
        businessId, order, referenceType: 'purchase_cancel', referenceId: order.id, cents: totalCents,
        debit: PO_PAYABLE_ACCOUNT, credit: PO_INVENTORY_ACCOUNT, description: `Cancelled: PO ${order.po_number}`
      });

      for (const item of received) {
        const quantity = item.received_quantity;
        const value = fromCents(receivedCents(item, quantity));
        await client.query(
          `UPDATE inventory_items
              SET cost_price = CASE WHEN current_stock > $3::numeric AND current_stock * cost_price >= $2::numeric
                                    THEN ROUND((current_stock * cost_price - $2::numeric) / (current_stock - $3::numeric), 2)
                                    ELSE cost_price END
            WHERE id = $1 AND business_id = $4`,
          [item.inventory_item_id, value, quantity, businessId]);
        try {
          await client.query('SELECT update_inventory_stock($1, $2, $3)', [item.inventory_item_id, -quantity, 'adjustment']);
        } catch (error) {
          if (!error.message.includes('INSUFFICIENT_STOCK')) throw error;
          throw new PurchaseOrderError('INSUFFICIENT_STOCK',
            `"${item.item_name}": not enough stock left to take back ${quantity}`, 409);
        }
        await client.query(
          `INSERT INTO inventory_transactions (business_id, inventory_item_id, transaction_type, quantity,
             unit_cost, reference_type, reference_id, journal_entry_id, notes, created_by)
           VALUES ($1, $2, 'adjustment', $3, $4, 'purchase_order', $5, $6, $7, $8)`,
          [businessId, item.inventory_item_id, -quantity, (Number(value) / quantity).toFixed(4), order.id, journalId,
            `PO ${order.po_number} cancelled`, userId]);
        await client.query('UPDATE purchase_order_items SET received_quantity = 0 WHERE id = $1', [item.id]);
      }

      const updated = (await client.query(
        `UPDATE purchase_orders
            SET status = 'cancelled', cancelled_at = NOW(), cancel_journal_entry_id = $1,
                cancel_reason = $2, updated_at = NOW()
          WHERE id = $3 AND business_id = $4 RETURNING *`,
        [journalId, reason || null, order.id, businessId])).rows[0];
      return { order: updated, items: received };
    });

    await auditLogger.logAction({
      businessId, userId, action: 'purchase_order.cancelled', resourceType: 'purchase_order', resourceId: orderId,
      newValues: { status: 'cancelled', reason }
    });
    if (sharedClient) return result;
    await syncProducts(result.items, userId);
    return this.getPurchaseOrderById(businessId, orderId);
  }

  /**
   * Pay a received purchase order, in full or in part. One transaction: the payment row,
   * the journal entry, the wallet movement and the order totals commit or fail together.
   */
  static async payPurchaseOrder(businessId, orderId, paymentData, userId, sharedClient = null) {
    const result = await inTransaction(sharedClient, 'pay_po', async (client) => {
      const found = await client.query(
        `SELECT *, order_date::text AS order_day FROM purchase_orders
          WHERE id = $1 AND business_id = $2 FOR UPDATE`,
        [orderId, businessId]);
      const order = found.rows[0];
      if (!order) throw new PurchaseOrderError('PO_NOT_FOUND', 'Purchase order not found', 404);
      if (paymentData.supplier_id && paymentData.supplier_id !== order.supplier_id) {
        throw new PurchaseOrderError('PO_SUPPLIER_MISMATCH', 'This supplier is not the supplier on the purchase order');
      }

      const amountCents = toCents(paymentData.amount);
      if (!(amountCents > 0)) {
        throw new PurchaseOrderError('INVALID_PAYMENT', 'Payment amount must be greater than 0', 400);
      }

      const key = paymentData.idempotency_key || null;
      if (key) {
        const earlier = await client.query(
          'SELECT * FROM vendor_payments WHERE business_id = $1 AND idempotency_key = $2', [businessId, key]);
        const previous = earlier.rows[0];
        if (previous) {
          if (previous.purchase_order_id !== order.id || toCents(previous.amount) !== amountCents) {
            throw new PurchaseOrderError('IDEMPOTENCY_KEY_REUSED', 'This idempotency key was used for another payment', 409);
          }
          return {
            vendor_payment: previous,
            journal_entry: null,
            order_update: { paid_amount: order.paid_amount, payment_status: order.payment_status },
            idempotent_replay: true
          };
        }
      }

      if (!['received', 'partially_received'].includes(order.status)) {
        throw new PurchaseOrderError('PO_NOT_RECEIVED', 'Only a received purchase order can be paid', 409);
      }
      const method = paymentData.payment_method;
      if (!PO_PAYMENT_METHODS[method]) {
        throw new PurchaseOrderError('PO_METHOD_NOT_A_PAYMENT',
          'Choose cash, bank or mobile_money. An unpaid order is already in accounts payable.');
      }
      const paidCents = toCents(order.paid_amount || 0);
      const totalCents = toCents(order.total_amount);
      const payableCents = order.status === 'received' ? totalCents
        : (await lockItems(client, businessId, orderId))
          .reduce((sum, i) => sum + receivedCents(i, i.received_quantity), 0);
      if (amountCents > payableCents - paidCents) {
        throw new PurchaseOrderError('PO_OVERPAYMENT',
          `Payment exceeds the remaining balance of ${fromCents(payableCents - paidCents)}`);
      }

      const todayResult = await client.query(
        `SELECT LEAST((now() AT TIME ZONE COALESCE(timezone, 'UTC'))::date, CURRENT_DATE)::text AS today
           FROM businesses WHERE id = $1`, [businessId]);
      const today = todayResult.rows[0].today;
      const given = paymentData.payment_date;
      const day = !given ? today : (given instanceof Date ? given.toISOString() : String(given)).slice(0, 10);
      if (day > today) throw new PurchaseOrderError('PAYMENT_DATE_IN_FUTURE', 'Payment date cannot be in the future');
      if (day < order.order_day) {
        throw new PurchaseOrderError('PAYMENT_DATE_BEFORE_ORDER', 'Payment date is before the order date');
      }

      const wallet = await WalletService.resolvePaymentWallet(
        client, businessId, PO_PAYMENT_METHODS[method], paymentData.wallet_id || null);
      const locked = await client.query(
        'SELECT current_balance FROM money_wallets WHERE id = $1 AND business_id = $2 FOR UPDATE',
        [wallet.wallet_id, businessId]);
      // Same policy as inventory purchases: cash and mobile money cannot go negative
      if (method !== 'bank' && toCents(locked.rows[0].current_balance) < amountCents) {
        throw new PurchaseOrderError('INSUFFICIENT_WALLET_BALANCE',
          `${wallet.wallet_name} only has ${locked.rows[0].current_balance} available`);
      }

      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`payment_number:${businessId}`]);
      const prefix = `PAY-${today.slice(0, 7)}-`;
      const sequence = await client.query(
        `SELECT COALESCE(MAX(CAST(SUBSTRING(payment_number FROM '[0-9]+$') AS INTEGER)), 0) + 1 AS next
           FROM vendor_payments WHERE business_id = $1 AND payment_number LIKE $2`,
        [businessId, `${prefix}%`]);
      const paymentNumber = prefix + String(sequence.rows[0].next).padStart(4, '0');

      const inserted = await client.query(
        `INSERT INTO vendor_payments (
          business_id, purchase_order_id, supplier_id, payment_date, amount, payment_method,
          wallet_id, reference_number, payment_number, notes, created_by, idempotency_key
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
        [businessId, order.id, order.supplier_id, day, fromCents(amountCents), method,
          wallet.wallet_id, paymentData.reference_number || null, paymentNumber,
          paymentData.notes || '', userId, key]);
      const payment = inserted.rows[0];

      const journal = await AccountingService.createJournalEntry({
        business_id: businessId,
        description: `Payment for PO ${order.po_number}`,
        journal_date: day,
        reference_type: 'vendor_payment',
        reference_id: payment.id,
        lines: [
          { account_code: PO_PAYABLE_ACCOUNT, line_type: 'debit', amount: fromCents(amountCents),
            description: `Reduction in AP for PO ${order.po_number}` },
          { account_code: wallet.account_code, line_type: 'credit', amount: fromCents(amountCents),
            wallet_id: wallet.wallet_id, description: `Payment for PO ${order.po_number} via ${method}` }
        ]
      }, userId, client);

      await client.query('UPDATE vendor_payments SET journal_entry_id = $1 WHERE id = $2',
        [journal.journal_entry.id, payment.id]);
      payment.journal_entry_id = journal.journal_entry.id;

      const newPaid = paidCents + amountCents;
      const newStatus = newPaid >= totalCents ? 'paid' : 'partial';
      await client.query(
        `UPDATE purchase_orders
            SET paid_amount = $1, payment_status = $2, payment_method = $3,
                last_payment_date = NOW(), updated_at = NOW()
          WHERE id = $4 AND business_id = $5`,
        [fromCents(newPaid), newStatus, method, order.id, businessId]);

      return {
        vendor_payment: payment,
        journal_entry: journal.journal_entry,
        order_update: { paid_amount: fromCents(newPaid), payment_status: newStatus },
        idempotent_replay: false
      };
    });

    if (!result.idempotent_replay) {
      await auditLogger.logAction({
        businessId, userId, action: 'purchase_order.paid', resourceType: 'vendor_payment',
        resourceId: result.vendor_payment.id,
        newValues: { purchase_order_id: orderId, amount: result.vendor_payment.amount, ...result.order_update }
      });
    }
    return result;
  }

  /**
   * Get purchase order payments
   */
  static async getPurchaseOrderPayments(businessId, orderId) {
    const client = await getClient();

    try {
      const result = await client.query(
        `SELECT vp.*,
                w.name as wallet_name,
                je.reference_number as journal_reference
         FROM vendor_payments vp
         LEFT JOIN money_wallets w ON vp.wallet_id = w.id
         LEFT JOIN journal_entries je ON vp.journal_entry_id = je.id
         WHERE vp.business_id = $1 AND vp.purchase_order_id = $2
         ORDER BY vp.payment_date DESC, vp.created_at DESC`,
        [businessId, orderId]
      );

      return result.rows;
    } catch (error) {
      log.error('Error fetching payments:', error);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Get accounts payable aging report
   */
  static async getApAgingReport(businessId) {
    const client = await getClient();

    try {
      const result = await client.query(
        `SELECT
          s.id as supplier_id,
          s.name as supplier_name,
          s.email as supplier_email,
          s.phone as supplier_phone,
          COUNT(po.id) as po_count,
          SUM(po.payable - COALESCE(po.paid_amount, 0)) as total_balance,
          SUM(CASE
            WHEN CURRENT_DATE - po.order_date <= 30 THEN po.payable - COALESCE(po.paid_amount, 0)
            ELSE 0
          END) as current_balance,
          SUM(CASE
            WHEN CURRENT_DATE - po.order_date > 30 AND CURRENT_DATE - po.order_date <= 60
            THEN po.payable - COALESCE(po.paid_amount, 0)
            ELSE 0
          END) as balance_31_60_days,
          SUM(CASE
            WHEN CURRENT_DATE - po.order_date > 60 AND CURRENT_DATE - po.order_date <= 90
            THEN po.payable - COALESCE(po.paid_amount, 0)
            ELSE 0
          END) as balance_61_90_days,
          SUM(CASE
            WHEN CURRENT_DATE - po.order_date > 90
            THEN po.payable - COALESCE(po.paid_amount, 0)
            ELSE 0
          END) as balance_over_90_days
         FROM (
           SELECT o.*, CASE WHEN o.status = 'partially_received' THEN
             (SELECT COALESCE(SUM(CASE WHEN i.received_quantity >= i.quantity THEN i.total_cost
                                       ELSE i.received_quantity * i.unit_cost END), 0)
                FROM purchase_order_items i WHERE i.purchase_order_id = o.id)
             ELSE o.total_amount END AS payable
           FROM purchase_orders o) po
         JOIN suppliers s ON po.supplier_id = s.id
         WHERE po.business_id = $1
           AND po.status IN ('received', 'partially_received')
           AND (po.paid_amount IS NULL OR po.paid_amount < po.payable)
         GROUP BY s.id, s.name, s.email, s.phone
         ORDER BY total_balance DESC`,
        [businessId]
      );

      // Calculate totals
      const totals = {
        total_balance: 0,
        current_balance: 0,
        balance_31_60_days: 0,
        balance_61_90_days: 0,
        balance_over_90_days: 0,
        supplier_count: result.rows.length
      };

      result.rows.forEach(row => {
        totals.total_balance += parseFloat(row.total_balance) || 0;
        totals.current_balance += parseFloat(row.current_balance) || 0;
        totals.balance_31_60_days += parseFloat(row.balance_31_60_days) || 0;
        totals.balance_61_90_days += parseFloat(row.balance_61_90_days) || 0;
        totals.balance_over_90_days += parseFloat(row.balance_over_90_days) || 0;
      });

      return {
        suppliers: result.rows,
        totals: totals,
        generated_at: new Date()
      };
    } catch (error) {
      log.error('Error fetching AP aging report:', error);
      throw error;
    } finally {
      client.release();
    }
  }
}
