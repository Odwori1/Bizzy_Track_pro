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
   * Receive purchase order — creates accounting entries, updates stock,
   * and records received_quantity for every line item.
   *
   * v23.0 Step C implementation.
   *
   * DESIGN DECISION (multi-item PO / journal_entries unique constraint):
   * journal_entries has a UNIQUE constraint on (business_id, reference_type,
   * reference_id). Calling createJournalEntryForInventoryPurchase() once per
   * line item — the report's original literal design — would reuse the PO's
   * own id as reference_id on every call, violating that constraint on the
   * second item of any multi-item PO (invisible with single-item POs, which
   * is why this wasn't caught earlier). Fixed by creating ONE CONSOLIDATED
   * journal entry for the whole receive event (Dr 1300 total / Cr 2100
   * total), while still writing a SEPARATE inventory_transactions row per
   * line item — each pointing at the shared journal_entry_id — so per-item
   * FIFO valuation and any future single-item reversal have a real,
   * individually-attributable amount to work from without reconstructing it.
   *
   * No payment_method resolution here (unlike recordInventoryPurchase()):
   * receiving always credits 2100 (Accounts Payable) — the goods-received-
   * not-yet-paid pattern. Actual payment happens later via payPurchaseOrder().
   *
   * SCOPE: full-receive-only (Step F/partial receiving deferred). Every line
   * item must have a non-null inventory_item_id; a PO with any untracked
   * (product_id-only or unlinked) line items is rejected outright, listing
   * which item(s) are the problem, rather than silently skipped or misposted.
   *
   * REVERSAL: not implemented here — no cancellation/reversal path exists yet
   * for a received PO anywhere in the codebase (see audit memory). Design for
   * when it's built: never void this consolidated entry to reverse a single
   * item — post a new, small corrective entry for just that item's amount and
   * decrement only that item's received_quantity/stock. The consolidated
   * entry stays valid for whichever items weren't reversed. Only a full-PO
   * reversal should void this entry (and post an equal-and-opposite one).
   */
  static async receivePurchaseOrder(businessId, orderId, userId) {
    const client = await getClient();

    try {
      await client.query('BEGIN');

      const orderResult = await client.query(
        `SELECT * FROM purchase_orders WHERE id = $1 AND business_id = $2 FOR UPDATE`,
        [orderId, businessId]
      );

      if (orderResult.rows.length === 0) {
        throw new Error('Purchase order not found or access denied');
      }

      const order = orderResult.rows[0];

      if (order.status !== 'confirmed') {
        throw new Error(`Cannot receive order in ${order.status} status`);
      }

      const itemsResult = await client.query(
        `SELECT * FROM purchase_order_items WHERE purchase_order_id = $1 AND business_id = $2`,
        [orderId, businessId]
      );

      const items = itemsResult.rows;

      if (items.length === 0) {
        throw new Error('Purchase order has no line items to receive');
      }

      // Fail closed: every item must be inventory-tracked. List which ones
      // aren't rather than silently skipping or misposting them.
      const untracked = items.filter(item => !item.inventory_item_id);
      if (untracked.length > 0) {
        throw new Error(
          `Cannot receive: ${untracked.length} line item(s) have no inventory_item_id ` +
          `(untracked items are outside this receive implementation's scope): ` +
          untracked.map(i => i.item_name).join(', ')
        );
      }

      const inventoryItemIds = items.map(i => i.inventory_item_id);
      const inventoryItemsResult = await client.query(
        `SELECT id, name FROM inventory_items WHERE id = ANY($1::uuid[]) AND business_id = $2`,
        [inventoryItemIds, businessId]
      );
      const itemNameById = new Map(inventoryItemsResult.rows.map(r => [r.id, r.name]));

      for (const item of items) {
        if (!itemNameById.has(item.inventory_item_id)) {
          throw new Error(
            `Inventory item ${item.inventory_item_id} referenced by PO item ` +
            `'${item.item_name}' not found or access denied`
          );
        }
      }

      // ── Consolidated journal entry for the whole receive event ────────────
      const totalAmount = items.reduce((sum, item) => sum + parseFloat(item.total_cost), 0);

      const journalEntry = await AccountingService.createJournalEntry(
        {
          business_id: businessId,
          description: `Inventory Received: PO ${order.po_number} (${items.length} item${items.length > 1 ? 's' : ''})`,
          journal_date: new Date(),
          reference_type: 'purchase_order',
          reference_id: order.id,
          lines: [
            {
              account_code: '1300',
              description: `Inventory received for PO ${order.po_number}`,
              amount: totalAmount,
              line_type: 'debit'
            },
            {
              account_code: '2100',
              description: `Accounts payable for PO ${order.po_number}`,
              amount: totalAmount,
              line_type: 'credit'
            }
          ]
        },
        userId,
        client
      );

      // ── Per-item: stock update + inventory_transactions row + received_quantity ──
      const inventoryTransactions = [];

      for (const item of items) {
        const quantity = parseFloat(item.quantity);
        const unitCost = parseFloat(item.unit_cost);
        const itemName = itemNameById.get(item.inventory_item_id);

        await client.query(
          'SELECT update_inventory_stock($1, $2, $3) as new_stock',
          [item.inventory_item_id, quantity, 'purchase']
        );

        const txResult = await client.query(
          `INSERT INTO inventory_transactions (
            business_id, inventory_item_id, transaction_type,
            quantity, unit_cost, reference_type, reference_id,
            journal_entry_id, notes, created_by
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
          RETURNING *`,
          [
            businessId,
            item.inventory_item_id,
            'purchase',
            quantity,
            unitCost,
            'purchase_order',
            order.id,
            journalEntry.journal_entry.id,
            `PO Receipt: ${quantity} units of ${itemName} (PO ${order.po_number})`,
            userId
          ]
        );

        inventoryTransactions.push(txResult.rows[0]);

        // Full-receive-only: received_quantity = ordered quantity.
        await client.query(
          `UPDATE purchase_order_items SET received_quantity = $1 WHERE id = $2`,
          [item.quantity, item.id]
        );
      }

      const result = await client.query(
        `UPDATE purchase_orders
         SET status = 'received', updated_at = NOW()
         WHERE id = $1 AND business_id = $2
         RETURNING *`,
        [orderId, businessId]
      );

      await auditLogger.logAction({
        businessId,
        userId,
        action: 'purchase_order.received',
        resourceType: 'purchase_order',
        resourceId: orderId,
        newValues: {
          status: 'received',
          items_received: items.length,
          total_amount: totalAmount,
          journal_entry_id: journalEntry.journal_entry.id
        }
      });

      await client.query('COMMIT');

      // Sync each received item to its linked product row, if any. Moved to
      // AFTER commit — InventoryAccountingService.syncInventoryToProduct()
      // opens its own connection/transaction and must not run inside this
      // function's transaction (confirmed: this function also holds a
      // FOR UPDATE lock on the PO row, making the risk worse than the other
      // two call sites). Best-effort/non-fatal: a receive that succeeded in
      // accounting/stock terms should not roll back just because
      // POS-catalog sync failed afterward.
      for (const item of items) {
        try {
          await InventoryAccountingService.syncInventoryToProduct(item.inventory_item_id, userId);
        } catch (syncError) {
          log.warn(`Failed to sync inventory to product after PO receive:`, syncError);
        }
      }

      const completeOrder = await this.getPurchaseOrderById(businessId, orderId);
      return {
        ...completeOrder,
        journal_entry: journalEntry,
        inventory_transactions: inventoryTransactions
      };

    } catch (error) {
      await client.query('ROLLBACK');
      log.error('Purchase order receive error:', error);
      throw error;
    } finally {
      client.release();
    }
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

      if (order.status !== 'received') {
        throw new PurchaseOrderError('PO_NOT_RECEIVED', 'Only a received purchase order can be paid', 409);
      }
      const method = paymentData.payment_method;
      if (!PO_PAYMENT_METHODS[method]) {
        throw new PurchaseOrderError('PO_METHOD_NOT_A_PAYMENT',
          'Choose cash, bank or mobile_money. An unpaid order is already in accounts payable.');
      }
      const paidCents = toCents(order.paid_amount || 0);
      const totalCents = toCents(order.total_amount);
      if (amountCents > totalCents - paidCents) {
        throw new PurchaseOrderError('PO_OVERPAYMENT',
          `Payment exceeds the remaining balance of ${fromCents(totalCents - paidCents)}`);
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
          SUM(po.total_amount - COALESCE(po.paid_amount, 0)) as total_balance,
          SUM(CASE
            WHEN CURRENT_DATE - po.order_date <= 30 THEN po.total_amount - COALESCE(po.paid_amount, 0)
            ELSE 0
          END) as current_balance,
          SUM(CASE
            WHEN CURRENT_DATE - po.order_date > 30 AND CURRENT_DATE - po.order_date <= 60
            THEN po.total_amount - COALESCE(po.paid_amount, 0)
            ELSE 0
          END) as balance_31_60_days,
          SUM(CASE
            WHEN CURRENT_DATE - po.order_date > 60 AND CURRENT_DATE - po.order_date <= 90
            THEN po.total_amount - COALESCE(po.paid_amount, 0)
            ELSE 0
          END) as balance_61_90_days,
          SUM(CASE
            WHEN CURRENT_DATE - po.order_date > 90
            THEN po.total_amount - COALESCE(po.paid_amount, 0)
            ELSE 0
          END) as balance_over_90_days
         FROM purchase_orders po
         JOIN suppliers s ON po.supplier_id = s.id
         WHERE po.business_id = $1
           AND po.status = 'received'
           AND (po.paid_amount IS NULL OR po.paid_amount < po.total_amount)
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
