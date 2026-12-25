/*<<<HELPERS>>>*/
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

/*<<<CREATE>>>*/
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

/*<<<PAY>>>*/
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

/*<<<VENDOR>>>*/
  /**
   * Create a new vendor payment. Same rules and accounting as paying the purchase order.
   */
  static async createPayment(paymentData, businessId, userId, sharedClient = null) {
    const result = await PurchaseOrderService.payPurchaseOrder(
      businessId, paymentData.purchase_order_id, paymentData, userId, sharedClient);
    return result.vendor_payment;
  }

/*<<<END>>>*/
