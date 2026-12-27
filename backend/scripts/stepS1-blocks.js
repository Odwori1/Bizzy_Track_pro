/*<<<STOCK>>>*/
// STEPS1-APPLIED  Stock and cost of sales follow the invoice: out at issue, back at cancel.
async function postCostEntry(client, userId, invoice, referenceType, cents, debit, credit) {
  if (cents <= 0) return null;
  const amount = (cents / 100).toFixed(2);
  const description = `Cost of sales: invoice ${invoice.invoice_number}`;
  const journal = await AccountingService.createJournalEntry({
    business_id: invoice.business_id,
    description,
    reference_type: referenceType,
    reference_id: invoice.id,
    lines: [
      { account_code: debit, line_type: 'debit', amount, description },
      { account_code: credit, line_type: 'credit', amount, description }
    ]
  }, userId, client);
  return journal.journal_entry.id;
}

const recordStockMovement = (client, invoice, userId, type, itemId, quantity, unitCost, entryId) => client.query(
  `INSERT INTO inventory_transactions (business_id, inventory_item_id, transaction_type, quantity,
     unit_cost, reference_type, reference_id, journal_entry_id, notes, created_by)
   VALUES ($1, $2, $3, $4, $5, 'invoice', $6, $7, $8, $9)`,
  [invoice.business_id, itemId, type, quantity, unitCost, invoice.id, entryId,
    `Invoice ${invoice.invoice_number}`, userId]);

async function postInvoiceStock(client, invoice, userId) {
  const lines = `FROM invoice_line_items l
    JOIN products p ON p.id = l.product_id AND p.business_id = $2
   WHERE l.invoice_id = $1 AND l.service_id IS NULL AND p.inventory_item_id IS NOT NULL`;
  const ids = [invoice.id, invoice.business_id];
  // lock first, in a fixed order, so the cost read below cannot change underneath us
  await client.query(
    `SELECT id FROM inventory_items WHERE business_id = $2 AND id IN (SELECT p.inventory_item_id ${lines})
      ORDER BY id FOR UPDATE`, ids);
  const sold = (await client.query(
    `SELECT i.id, i.name, i.cost_price::text AS cost, q.quantity
       FROM (SELECT p.inventory_item_id AS id, SUM(l.quantity)::text AS quantity ${lines} GROUP BY 1) q
       JOIN inventory_items i ON i.id = q.id AND i.business_id = $2 ORDER BY i.id`, ids)).rows;
  if (sold.length === 0) return;

  const cents = sold.reduce((sum, s) => sum + Math.round(Number(s.quantity) * Number(s.cost) * 100), 0);
  const entryId = await postCostEntry(client, userId, invoice, 'invoice_cogs', cents, '5100', '1300');
  for (const item of sold) {
    try {
      await client.query('SELECT update_inventory_stock($1, $2, $3)', [item.id, item.quantity, 'sale']);
    } catch (error) {
      if (!error.message.includes('INSUFFICIENT_STOCK')) throw error;
      throw new InvoiceError('INSUFFICIENT_STOCK',
        `Not enough stock of "${item.name}" for invoice ${invoice.invoice_number}`, 409);
    }
    await recordStockMovement(client, invoice, userId, 'sale', item.id, -Number(item.quantity), item.cost, entryId);
  }
}

async function reverseInvoiceStock(client, invoice, userId) {
  const sold = (await client.query(
    `SELECT inventory_item_id AS id, (-quantity)::text AS quantity, unit_cost::text AS cost
       FROM inventory_transactions
      WHERE business_id = $1 AND reference_type = 'invoice' AND reference_id = $2 AND transaction_type = 'sale'
      ORDER BY inventory_item_id`, [invoice.business_id, invoice.id])).rows.filter((s) => s.id);
  if (sold.length === 0) return;

  const cents = sold.reduce((sum, s) => sum + Math.round(Number(s.quantity) * Number(s.cost) * 100), 0);
  const entryId = await postCostEntry(client, userId, invoice, 'invoice_cogs_cancel', cents, '1300', '5100');
  for (const item of sold) {
    await client.query(
      `UPDATE inventory_items
          SET cost_price = ROUND((GREATEST(COALESCE(current_stock, 0), 0) * cost_price + $2::numeric * $3::numeric)
                           / (GREATEST(COALESCE(current_stock, 0), 0) + $2::numeric), 2)
        WHERE id = $1 AND business_id = $4`, [item.id, item.quantity, item.cost, invoice.business_id]);
    await client.query('SELECT update_inventory_stock($1, $2, $3)', [item.id, item.quantity, 'return']);
    await recordStockMovement(client, invoice, userId, 'adjustment', item.id, item.quantity, item.cost, entryId);
  }
}

/*<<<END>>>*/
