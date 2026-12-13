/*<<<REGION2>>>*/
  /**
   * Create an invoice.
   *
   * STEP 4a (v29.0):
   *  - customer / product / service must exist for this business (named 404s)
   *  - sales tax is VAT only; no withholding is added to the bill
   *  - zero-price lines are allowed (D7/D8); quantity must be > 0
   *  - header subtotal / tax / total are summed from the STORED line values,
   *    so they always equal the lines to the cent (F-11)
   *  - zero tax is stored as 0, not NULL, so the generated tax_amount is 0 (F-45)
   *  - tax rows are recorded in the same transaction, with the real tax type
   *    and the invoice month; a failure fails the invoice
   *  - discounts get the REAL line-item ids (F-14)
   *  STEP 4b (v29.0): discounts now run INSIDE the same transaction, on the same
   *  connection (the engine never commits an external client). Therefore:
   *    - an invalid or unknown promo code, or any discount failure when a promo
   *      code was supplied, fails the whole invoice (422, nothing saved);
   *    - an unexpected discount-engine error WITHOUT a promo code does not block
   *      billing: that step is rolled back to a savepoint, the invoice is saved
   *      without a discount, and the response says so in `discount_error`;
   *    - the engine's {success:false} results (it does not throw for a bad
   *      promo) are now handled instead of being treated as "no discount".
   *  - optional 4th argument `sharedClient`: run inside the caller's transaction
   *    (checks and future callers). Discounts are supported there too.
   */
  // STEP4B-APPLIED
  async createInvoice(invoiceData, userId, businessId, sharedClient = null) {
    const ownsTransaction = !sharedClient;
    const hasPromo = !!invoiceData.promo_code;
    const wantsDiscounts = hasPromo || invoiceData.apply_discounts !== false;

    const client = ownsTransaction ? await getClient() : sharedClient;
    let phaseOneDone = false;

    try {
      if (ownsTransaction) await client.query('BEGIN');

      // ---- validate input before touching anything
      if (!invoiceData.customer_id) {
        throw new InvoiceError('INVALID_INVOICE', 'Customer ID is required', 400);
      }
      if (!Array.isArray(invoiceData.line_items) || invoiceData.line_items.length === 0) {
        throw new InvoiceError('INVALID_INVOICE', 'At least one line item is required', 400);
      }
      invoiceData.line_items.forEach((item, i) => {
        if (!item.description) {
          throw new InvoiceError('INVALID_INVOICE', `Line item ${i + 1}: description is required`, 400);
        }
        if (!(Number(item.quantity) > 0)) {
          throw new InvoiceError('INVALID_INVOICE', `Line item ${i + 1}: quantity must be greater than 0`, 400);
        }
        const price = Number(item.unit_price);
        if (item.unit_price === undefined || item.unit_price === null || !Number.isFinite(price) || price < 0) {
          throw new InvoiceError('INVALID_INVOICE', `Line item ${i + 1}: unit_price must be 0 or more`, 400);
        }
      });

      const customerType = await InvoiceTaxCalculator.getCustomerType(client, invoiceData.customer_id, businessId);

      // ================ SIMPLE & ROBUST DATE HANDLING ================
      const toUTCISOString = (dateInput) => {
        if (!dateInput) {
          return new Date().toISOString();
        }
        try {
          if (typeof dateInput === "string" && dateInput.includes("T")) {
            return dateInput;
          }
          if (typeof dateInput === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dateInput)) {
            return new Date(dateInput + "T00:00:00Z").toISOString();
          }
          const date = new Date(dateInput);
          if (isNaN(date.getTime())) {
            return new Date().toISOString();
          }
          return date.toISOString();
        } catch (error) {
          return new Date().toISOString();
        }
      };

      const toDateOnlyString = (dateInput) => {
        if (!dateInput) {
          return new Date().toISOString().split("T")[0];
        }
        try {
          const date = new Date(dateInput);
          if (isNaN(date.getTime())) {
            return new Date().toISOString().split("T")[0];
          }
          return date.toISOString().split("T")[0];
        } catch (error) {
          return new Date().toISOString().split("T")[0];
        }
      };

      const transactionDate = toUTCISOString(invoiceData.invoice_date);
      const transactionDateForTax = toDateOnlyString(invoiceData.invoice_date);
      const dueDate = invoiceData.due_date ? toUTCISOString(invoiceData.due_date) : null;

      // ---- tax rate per line (VAT only), and provisional header numbers
      const lineCalcs = [];
      let provisionalSubtotal = 0;
      let provisionalTax = 0;
      for (const item of invoiceData.line_items) {
        const calc = await InvoiceTaxCalculator.calculateLineItemTax(
          client, businessId, item, transactionDateForTax, customerType
        );
        lineCalcs.push(calc);
        provisionalSubtotal += calc.itemTotal;
        provisionalTax += round2(calc.itemTotal * calc.taxRate / 100);
      }
      provisionalSubtotal = round2(provisionalSubtotal);
      provisionalTax = round2(provisionalTax);

      // ================ Invoice number: advisory lock keeps it atomic ================
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1::text || \'_invoice\'))',
        [businessId]
      );

      const countResult = await client.query(
        `SELECT COALESCE(MAX(CAST(SUBSTRING(invoice_number FROM 5) AS INTEGER)), 0) + 1 as next_num
           FROM invoices
          WHERE business_id = $1
            AND invoice_number ~ '^INV-[0-9]+$'`,
        [businessId]
      );
      const invoiceNumber = `INV-${parseInt(countResult.rows[0].next_num).toString().padStart(4, '0')}`;

      // ---- header (provisional numbers; corrected from the stored lines below)
      const invoiceResult = await client.query(
        `INSERT INTO invoices (
           business_id, invoice_number, invoice_date, due_date,
           job_id, customer_id, subtotal, tax_amount, tax_rate,
           discount_amount, total_amount, notes, terms, created_by,
           requires_approval, approval_id
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         RETURNING id, invoice_number`,
        [
          businessId,
          invoiceNumber,
          transactionDate,
          dueDate,
          invoiceData.job_id || null,
          invoiceData.customer_id,
          provisionalSubtotal,
          provisionalTax,
          provisionalSubtotal > 0 ? round2(provisionalTax / provisionalSubtotal * 100) : 0,
          0,
          round2(provisionalSubtotal + provisionalTax),
          invoiceData.notes || '',
          invoiceData.terms || '',
          userId,
          false,
          null
        ]
      );
      const newInvoice = invoiceResult.rows[0];

      // ---- lines. total_price and tax_amount are GENERATED by the database.
      const lineRows = [];
      for (let i = 0; i < invoiceData.line_items.length; i++) {
        const item = invoiceData.line_items[i];
        const calc = lineCalcs[i];
        const lineItemId = await UUIDService.getUUID({ context: 'invoice_line_item' });

        const lineResult = await client.query(
          `INSERT INTO invoice_line_items (
               id, invoice_id, service_id, product_id, description,
               quantity, unit_price, tax_rate, tax_category_code, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
           RETURNING id, service_id, product_id, description, quantity, unit_price,
                     tax_rate, tax_category_code, total_price, tax_amount`,
          [
            lineItemId,
            newInvoice.id,
            item.service_id || null,
            item.product_id || null,
            item.description,
            item.quantity,
            item.unit_price,
            calc.taxRate, // 0 is stored as 0 (not NULL) so tax_amount is 0, not NULL
            calc.taxCategoryCode
          ]
        );
        lineRows.push(lineResult.rows[0]);
      }

      // ---- header = exact sum of the stored lines
      const sums = (await client.query(
        `SELECT COALESCE(SUM(total_price), 0) AS subtotal, COALESCE(SUM(tax_amount), 0) AS tax
           FROM invoice_line_items WHERE invoice_id = $1`,
        [newInvoice.id]
      )).rows[0];

      await client.query(
        `UPDATE invoices
            SET subtotal = $2::numeric,
                tax_amount = $3::numeric,
                tax_rate = CASE WHEN $2::numeric > 0 THEN ROUND($3::numeric / $2::numeric * 100, 2) ELSE 0 END,
                total_amount = $2::numeric + $3::numeric,
                updated_at = NOW()
          WHERE id = $1`,
        [newInvoice.id, sums.subtotal, sums.tax]
      );

      // ---- tax audit rows (same transaction, loud on failure)
      for (let i = 0; i < lineRows.length; i++) {
        await InvoiceTaxCalculator.createTaxTransaction(
          client, businessId, newInvoice.id, lineRows[i], lineCalcs[i],
          transactionDate, transactionDateForTax, customerType
        );
      }

      const subtotal = Number(sums.subtotal);
      const totalTax = Number(sums.tax);

      // ================ DISCOUNTS (same transaction, same connection) ================
      let discountResult = null;
      let requiresApproval = false;
      let approvalId = null;
      let discountAmount = 0;
      let discountError = null;

      if (wantsDiscounts) {
        await client.query('SAVEPOINT invoice_discounts');
        try {
          // REAL line-item ids (the engine's allocation rows reference invoice_line_items.id)
          const discountItems = lineRows.map((row) => ({
            id: row.id,
            amount: Number(row.unit_price),
            quantity: Number(row.quantity),
            type: row.service_id ? 'service' : 'product'
          }));

          const result = await DiscountRuleEngine.calculateFinalPrice({
            businessId,
            customerId: invoiceData.customer_id,
            items: discountItems,
            amount: subtotal,
            userId,
            transactionDate: transactionDateForTax,
            promoCode: invoiceData.promo_code,
            transactionId: newInvoice.id,
            transactionType: 'INVOICE',
            createAllocation: true,
            createJournalEntries: false,
            preApproved: false, // never taken from the client; approvals go through the approval flow
            client
          });

          if (result.requiresApproval) {
            discountResult = result;
            requiresApproval = true;
            approvalId = result.approval_id;
            await client.query(
              `UPDATE invoices
                  SET requires_approval = true,
                      approval_id = $1,
                      updated_at = NOW()
                WHERE id = $2`,
              [approvalId, newInvoice.id]
            );
          } else if (result.success === false) {
            // the engine reports bad promo codes this way instead of throwing
            throw new InvoiceError(
              result.error || 'DISCOUNT_FAILED',
              result.errorMessage || 'Discount calculation failed',
              422
            );
          } else {
            discountResult = result;
            if (result.totalDiscount > 0) {
              discountAmount = result.totalDiscount;
              // total is computed in SQL from the stored subtotal and tax
              await client.query(
                `UPDATE invoices
                    SET discount_amount = $1::numeric,
                        total_discount = $1::numeric,
                        total_amount = subtotal + tax_amount - $1::numeric,
                        discount_breakdown = $2,
                        updated_at = NOW()
                  WHERE id = $3`,
                [discountAmount, JSON.stringify(result.appliedDiscounts), newInvoice.id]
              );
            }
          }
          await client.query('RELEASE SAVEPOINT invoice_discounts');
        } catch (discountErr) {
          await client.query('ROLLBACK TO SAVEPOINT invoice_discounts');
          discountResult = null;
          requiresApproval = false;
          approvalId = null;
          discountAmount = 0;
          if (hasPromo) {
            // the caller asked for a specific promo code: never save the invoice without it
            throw discountErr instanceof InvoiceError
              ? discountErr
              : new InvoiceError('DISCOUNT_FAILED', `Discount could not be applied: ${discountErr.message}`, 422);
          }
          // automatic discounts only: do not block billing, but never hide it
          discountError = { code: discountErr.code || 'DISCOUNT_FAILED', message: discountErr.message };
          log.error('Automatic discount step failed; invoice saved WITHOUT discounts', {
            error: discountErr.message,
            invoiceId: newInvoice.id
          });
        }
      }

      if (ownsTransaction) await client.query('COMMIT');
      phaseOneDone = true;

      const completeInvoice = await this.getInvoiceById(newInvoice.id, businessId, client);
      if (!completeInvoice) {
        throw new Error('Failed to retrieve created invoice from database');
      }

      await auditLogger.logAction({
        businessId,
        userId,
        action: 'invoice.created',
        resourceType: 'invoice',
        resourceId: newInvoice.id,
        newValues: {
          invoice_number: newInvoice.invoice_number,
          subtotal,
          tax_amount: totalTax,
          total_amount: completeInvoice.total_amount,
          discount_amount: discountAmount || 0,
          line_item_count: invoiceData.line_items.length,
          customer_type: customerType,
          has_discounts: discountAmount > 0,
          discount_count: discountResult?.appliedDiscounts?.length || 0,
          requires_approval: requiresApproval,
          approval_id: approvalId,
          promo_code_used: invoiceData.promo_code || null,
          discount_error: discountError
        }
      });

      log.info('Invoice created', {
        invoiceId: newInvoice.id,
        invoiceNumber: newInvoice.invoice_number,
        businessId,
        userId,
        subtotal,
        taxAmount: totalTax,
        discountAmount,
        totalAmount: completeInvoice.total_amount,
        customerType,
        requiresApproval,
        discountError
      });

      return {
        ...completeInvoice,
        requires_approval: requiresApproval,
        approval_id: approvalId,
        discount_info: discountResult ? {
          total_discount: discountResult.totalDiscount,
          applied_discounts: discountResult.appliedDiscounts,
          allocation: discountResult.allocation
        } : null,
        discount_error: discountError,
        promo_code_used: invoiceData.promo_code
      };

    } catch (error) {
      if (ownsTransaction && !phaseOneDone) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          log.error('Invoice creation: ROLLBACK failed', rollbackError);
        }
      }
      log.error('Invoice creation failed', error);
      throw error;
    } finally {
      if (ownsTransaction) client.release();
    }
  },

/*<<<END>>>*/
