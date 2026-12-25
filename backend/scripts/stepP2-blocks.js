/*<<<RECEIVE>>>*/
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

/*<<<HELPERS>>>*/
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

/*<<<CONTROLLER>>>*/
  async cancelPurchaseOrder(req, res, next) {
    try {
      const { userId, businessId } = req.user;
      const order = await PurchaseOrderService.cancelPurchaseOrder(businessId, req.params.id, userId, req.body?.reason);
      res.json({ success: true, message: 'Purchase order cancelled', data: order });
    } catch (error) {
      log.error('Purchase order cancel controller error', error);
      if (error.status && error.code) {
        return res.status(error.status).json({ success: false, error: error.message, code: error.code });
      }
      next(error);
    }
  },

/*<<<SCHEMA>>>*/
export const receivePurchaseOrderSchema = Joi.object({
  // No body receives everything still outstanding
  items: Joi.array().items(Joi.object({
    item_id: Joi.string().uuid().required(),
    quantity: Joi.number().integer().min(1).required()
  })).min(1).optional(),
  idempotency_key: Joi.string().max(100).optional()
}).unknown(false);

export const cancelPurchaseOrderSchema = Joi.object({
  reason: Joi.string().max(300).optional().allow('')
});

/*<<<END>>>*/
