/*<<<REGION1>>>*/
  // STEP5C-APPLIED
  /**
   * Cancel an invoice (Step 5c).
   *
   *  - never issued (draft, or a legacy unissued row): marked cancelled, no ledger entry exists;
   *    a pending discount approval is cancelled and its allocations are voided
   *  - issued: posts the exact mirror of the issue entry (every line flipped between debit and
   *    credit; reference_type invoice_cancel), dated today in the business timezone (a closed
   *    period gives PERIOD_LOCKED), sets cancelled_at and cancel_journal_entry_id, voids the
   *    discount allocations and gives the promo use back (usage is counted at issue, D6)
   *  - a zero-total invoice has no issue entry, so it is simply marked cancelled
   *
   * Refused: already cancelled; any recorded payment (a paid or part-paid invoice needs a refund);
   * legacy money; a refund already made; an issued invoice whose invoice date falls inside a
   * reviewed, submitted or paid VAT return (it needs a credit note instead).
   *
   * optional 5th argument sharedClient: run inside the caller's transaction (all-or-nothing
   * through a savepoint called cancel_invoice).
   */
  async cancelInvoice(invoiceId, userId, businessId, reason = null, sharedClient = null) {
    const ownsTransaction = !sharedClient;
    const client = ownsTransaction ? await getClient() : sharedClient;
    let finished = false;
    const cleanReason = reason ? String(reason).trim().slice(0, 300) : null;

    try {
      if (ownsTransaction) await client.query('BEGIN');
      else await client.query('SAVEPOINT cancel_invoice');

      const found = await client.query(
        `SELECT * FROM invoices WHERE id = $1 AND business_id = $2 FOR UPDATE`,
        [invoiceId, businessId]
      );
      if (found.rows.length === 0) {
        throw new InvoiceError('INVOICE_NOT_FOUND', `Invoice not found: ${invoiceId}`, 404);
      }
      const invoice = found.rows[0];

      // ---- rules
      if (invoice.status === 'cancelled' || invoice.cancelled_at) {
        throw new InvoiceError('INVOICE_ALREADY_CANCELLED', `Invoice ${invoice.invoice_number} is already cancelled`, 409);
      }
      if (centsFromDecimal(invoice.refunded_amount, 'refunded_amount') > 0n) {
        throw new InvoiceError('INVOICE_HAS_REFUNDS', `Invoice ${invoice.invoice_number} already has a refund and cannot be cancelled`, 409);
      }
      const recorded = centsFromDecimal(
        (await client.query(
          `SELECT COALESCE(SUM(amount), 0)::text AS paid
             FROM invoice_payments WHERE invoice_id = $1 AND business_id = $2 AND status = 'recorded'`,
          [invoice.id, businessId]
        )).rows[0].paid,
        'recorded payments'
      );
      if (recorded > 0n) {
        throw new InvoiceError(
          'INVOICE_HAS_PAYMENTS',
          `Invoice ${invoice.invoice_number} has payments recorded; a paid or part-paid invoice needs a refund, not a cancellation`,
          409
        );
      }
      if (centsFromDecimal(invoice.amount_paid, 'amount_paid') > 0n) {
        throw new InvoiceError(
          invoice.issued_at ? 'INVOICE_HAS_PAYMENTS' : 'INVOICE_HAS_LEGACY_PAYMENT',
          `Invoice ${invoice.invoice_number} already has money recorded against it and cannot be cancelled`,
          409
        );
      }

      // ---- an issued invoice: filed-return rule, then the mirror entry
      let reversal = null;
      const promoIds = [];
      if (invoice.issued_at) {
        const filed = (await client.query(
          `SELECT return_number, status FROM vat_returns
            WHERE business_id = $1 AND status IN ('reviewed', 'submitted', 'paid')
              AND ($2::timestamptz AT TIME ZONE 'UTC')::date BETWEEN period_start AND period_end
            LIMIT 1`,
          [businessId, invoice.invoice_date]
        )).rows[0];
        if (filed) {
          throw new InvoiceError(
            'INVOICE_IN_FILED_RETURN',
            `Invoice ${invoice.invoice_number} is part of VAT return ${filed.return_number} (${filed.status}); issue a credit note or refund instead`,
            409
          );
        }

        if (invoice.issue_journal_entry_id) {
          const original = await client.query(
            `SELECT a.account_code, l.line_type, l.amount::text AS amount, l.description
               FROM journal_entry_lines l
               JOIN chart_of_accounts a ON a.id = l.account_id
              WHERE l.journal_entry_id = $1 AND l.business_id = $2
              ORDER BY l.created_at, l.id`,
            [invoice.issue_journal_entry_id, businessId]
          );
          if (original.rows.length === 0) {
            throw new InvoiceError('INVOICE_ENTRY_MISSING', `The issue entry of invoice ${invoice.invoice_number} has no lines to reverse`, 422);
          }
          reversal = await AccountingService.createJournalEntry(
            {
              business_id: businessId,
              description: `Invoice ${invoice.invoice_number} cancelled${cleanReason ? ': ' + cleanReason : ''}`,
              reference_type: 'invoice_cancel',
              reference_id: invoice.id,
              lines: original.rows.map((row) => ({
                account_code: row.account_code,
                line_type: row.line_type === 'debit' ? 'credit' : 'debit',
                amount: row.amount,
                description: `Reversal: ${row.description || 'invoice ' + invoice.invoice_number}`
              }))
            },
            userId,
            client
          );
        }

        // the promo uses counted at issue are given back
        let raw = invoice.discount_breakdown;
        if (typeof raw === 'string') {
          try { raw = JSON.parse(raw); } catch { raw = null; }
        }
        for (const part of (Array.isArray(raw) ? raw : [])) {
          if (part && part.type === 'PROMOTIONAL' && typeof part.id === 'string' && UUID_PATTERN.test(part.id)) promoIds.push(part.id);
        }
      }

      // ---- discount side effects
      await client.query(
        `UPDATE discount_allocations
            SET status = 'VOID', void_reason = 'Invoice cancelled', voided_by = $3, voided_at = NOW()
          WHERE invoice_id = $1 AND business_id = $2 AND status <> 'VOID'`,
        [invoice.id, businessId, userId]
      );
      if (invoice.approval_id) {
        await client.query(
          `UPDATE discount_approvals SET status = 'cancelled', updated_at = NOW()
            WHERE id = $1 AND business_id = $2 AND status = 'pending'`,
          [invoice.approval_id, businessId]
        );
      }
      for (const promoId of promoIds) {
        await client.query(
          `UPDATE promotional_discounts SET times_used = GREATEST(COALESCE(times_used, 0) - 1, 0)
            WHERE id = $1 AND business_id = $2`,
          [promoId, businessId]
        );
      }

      await client.query(
        `UPDATE invoices
            SET status = 'cancelled',
                cancelled_at = NOW(),
                cancel_journal_entry_id = $2,
                updated_at = NOW()
          WHERE id = $1`,
        [invoice.id, reversal ? reversal.journal_entry.id : null]
      );

      if (ownsTransaction) await client.query('COMMIT');
      else await client.query('RELEASE SAVEPOINT cancel_invoice');
      finished = true;

      const cancelled = await this.getInvoiceById(invoice.id, businessId, client);

      await auditLogger.logAction({
        businessId,
        userId,
        action: 'invoice.cancelled',
        resourceType: 'invoice',
        resourceId: invoice.id,
        oldValues: { status: invoice.status, issued: !!invoice.issued_at },
        newValues: {
          status: 'cancelled',
          reason: cleanReason,
          journal_entry_id: reversal ? reversal.journal_entry.id : null
        }
      });

      log.info('Invoice cancelled', {
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoice_number,
        businessId,
        userId,
        issued: !!invoice.issued_at,
        journalEntryId: reversal ? reversal.journal_entry.id : null
      });

      return {
        ...cancelled,
        cancel_entry: reversal
          ? { id: reversal.journal_entry.id, reference_number: reversal.journal_entry.reference_number }
          : null
      };

    } catch (error) {
      if (!finished) {
        try {
          await client.query(ownsTransaction ? 'ROLLBACK' : 'ROLLBACK TO SAVEPOINT cancel_invoice');
        } catch (rollbackError) {
          log.error('Invoice cancel: rollback failed', rollbackError);
        }
      }
      log.error('Invoice cancel failed', error);
      throw error;
    } finally {
      if (ownsTransaction) client.release();
    }
  },
/*<<<END>>>*/
