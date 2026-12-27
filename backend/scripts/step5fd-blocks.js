/*<<<SERVICE>>>*/
  // STEP5FD-APPLIED
  async isInvoiceApproval(approvalId, businessId) {
    if (!UUID_PATTERN.test(String(approvalId))) return false;
    const client = await getClient();
    try {
      const found = await client.query(
        `SELECT 1 FROM discount_approvals
          WHERE id = $1 AND business_id = $2 AND invoice_id IS NOT NULL AND approval_type = 'DISCOUNT'`,
        [approvalId, businessId]);
      return found.rows.length > 0;
    } finally {
      client.release();
    }
  },

  async approveInvoiceDiscount(approvalId, approverId, businessId, notes = null, sharedClient = null) {
    return this.decideInvoiceDiscount('approved', approvalId, approverId, businessId, notes, sharedClient);
  },

  async rejectInvoiceDiscount(approvalId, approverId, businessId, reason = null, sharedClient = null) {
    return this.decideInvoiceDiscount('rejected', approvalId, approverId, businessId, reason, sharedClient);
  },

  /** One transaction: the decision and, when approved, the discount on the invoice. */
  async decideInvoiceDiscount(decision, approvalId, approverId, businessId, notes, sharedClient) {
    const client = sharedClient || await getClient();
    try {
      await client.query(sharedClient ? 'SAVEPOINT decide_discount' : 'BEGIN');
      try {
        const approval = (await client.query(
          `SELECT * FROM discount_approvals
            WHERE id = $1 AND business_id = $2 AND invoice_id IS NOT NULL AND approval_type = 'DISCOUNT'
              FOR UPDATE`, [approvalId, businessId])).rows[0];
        if (!approval) throw new InvoiceError('APPROVAL_NOT_FOUND', 'Discount approval not found', 404);
        if (approval.status !== 'pending') {
          throw new InvoiceError('APPROVAL_NOT_PENDING', `This approval is already ${approval.status}`, 409);
        }
        const approver = (await client.query(
          'SELECT role FROM users WHERE id = $1 AND business_id = $2 AND is_active', [approverId, businessId])).rows[0];
        if (!approver) throw new InvoiceError('APPROVER_NOT_FOUND', 'Approver not found', 403);
        if (approval.requested_by === approverId && approver.role !== 'owner') {
          throw new InvoiceError('SELF_APPROVAL_NOT_ALLOWED', 'Someone else must decide your own discount request', 403);
        }
        const invoice = (await client.query(
          `SELECT *, to_char(invoice_date AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS invoice_day
             FROM invoices WHERE id = $1 AND business_id = $2 FOR UPDATE`,
          [approval.invoice_id, businessId])).rows[0];
        if (!invoice) throw new InvoiceError('INVOICE_NOT_FOUND', 'Invoice not found', 404);
        if (invoice.issued_at || invoice.status === 'cancelled') {
          throw new InvoiceError('INVOICE_NOT_OPEN', 'The invoice is already issued or cancelled', 409);
        }

        if (decision === 'approved') {
          const lines = (await client.query(
            'SELECT id, unit_price, quantity, service_id FROM invoice_line_items WHERE invoice_id = $1', [invoice.id])).rows;
          const promoCode = approval.metadata?.promo_code
            || /^Promo code: (.+?)(?: - Customer: .*)?$/.exec(approval.reason || '')?.[1];
          const result = await DiscountRuleEngine.calculateFinalPrice({
            businessId,
            customerId: invoice.customer_id,
            items: lines.map((l) => ({
              id: l.id, amount: Number(l.unit_price), quantity: Number(l.quantity),
              type: l.service_id ? 'service' : 'product'
            })),
            amount: Number(invoice.subtotal),
            userId: approval.requested_by || approverId,
            transactionDate: invoice.invoice_day,
            promoCode,
            transactionId: invoice.id,
            transactionType: 'INVOICE',
            createAllocation: true,
            createJournalEntries: false,
            preApproved: true,
            client
          });
          if (result.success === false || !(result.totalDiscount > 0)) {
            throw new InvoiceError('DISCOUNT_NO_LONGER_APPLICABLE',
              'This discount no longer applies to the invoice. Reject the request instead.', 422);
          }
          await client.query(
            `UPDATE invoices
                SET discount_amount = $1::numeric, total_discount = $1::numeric,
                    total_amount = subtotal + tax_amount - $1::numeric,
                    discount_breakdown = $2, updated_at = NOW()
              WHERE id = $3`,
            [result.totalDiscount, JSON.stringify(result.appliedDiscounts), invoice.id]);
        }

        const updated = (await client.query(
          `UPDATE discount_approvals
              SET status = $1::varchar, approved_by = $2, approved_at = NOW(), processed_at = NOW(),
                  rejection_reason = CASE WHEN $1::varchar = 'rejected' THEN $3::text ELSE rejection_reason END,
                  approval_notes = CASE WHEN $1::varchar = 'approved' THEN COALESCE($3::text, approval_notes)
                                        ELSE approval_notes END,
                  updated_at = NOW()
            WHERE id = $4 RETURNING *`,
          [decision, approverId, notes || null, approval.id])).rows[0];

        const result = { ...updated, invoice: await this.getInvoiceById(invoice.id, businessId, client) };
        await client.query(sharedClient ? 'RELEASE SAVEPOINT decide_discount' : 'COMMIT');
        await auditLogger.logAction({
          businessId, userId: approverId, action: `discount_approval.${decision}`,
          resourceType: 'discount_approval', resourceId: approval.id, newValues: { invoice_id: invoice.id }
        });
        return result;
      } catch (error) {
        await client.query(sharedClient ? 'ROLLBACK TO SAVEPOINT decide_discount' : 'ROLLBACK');
        throw error;
      }
    } finally {
      if (!sharedClient) client.release();
    }
  },

/*<<<STATUS>>>*/
  // Only two status changes can be requested; the others follow from payments
  async updateInvoiceStatus(invoiceId, status, userId, businessId) {
    if (status === 'sent') return this.issueInvoice(invoiceId, userId, businessId);
    if (status === 'cancelled') return this.cancelInvoice(invoiceId, userId, businessId);
    throw new InvoiceError('INVALID_STATUS_CHANGE',
      'Only "sent" and "cancelled" can be set. Paid status comes from recording payments.', 400);
  },

/*<<<CONTROLLER>>>*/
  async issue(req, res) {
    try {
      const { userId, businessId } = req.user;
      const invoice = await invoiceService.issueInvoice(req.params.id, userId, businessId);
      const business = await businessService.getBusinessProfile(businessId);
      res.json({ success: true, message: 'Invoice issued',
        data: await invoiceService.formatInvoiceForDisplay(invoice, business) });
    } catch (error) {
      log.error('Invoice issue controller error', { error: error.message });
      sendInvoiceError(res, error);
    }
  },

  async cancel(req, res) {
    try {
      const { userId, businessId } = req.user;
      const invoice = await invoiceService.cancelInvoice(req.params.id, userId, businessId, req.body?.reason || null);
      const business = await businessService.getBusinessProfile(businessId);
      res.json({ success: true, message: 'Invoice cancelled',
        data: await invoiceService.formatInvoiceForDisplay(invoice, business) });
    } catch (error) {
      log.error('Invoice cancel controller error', { error: error.message });
      sendInvoiceError(res, error);
    }
  },

/*<<<HELPER>>>*/
function sendInvoiceError(res, error) {
  if (error.status && error.code) {
    return res.status(error.status).json({ success: false, error: error.message, code: error.code });
  }
  if (error.message?.startsWith('INVOICE_STATE_VIOLATION')) {
    return res.status(409).json({ success: false, error: error.message, code: 'INVOICE_STATE_VIOLATION' });
  }
  return res.status(500).json({ success: false, error: 'Internal server error' });
}

/*<<<END>>>*/
