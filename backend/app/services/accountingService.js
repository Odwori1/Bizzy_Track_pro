// File: backend/app/services/accountingService.js
import { getClient } from '../utils/database.js';
import { auditLogger } from '../utils/auditLogger.js';
import { log } from '../utils/logger.js';

/**
 * GAAP-COMPLIANT ACCOUNTING SERVICE
 * FIXED: Schema mismatch - removed created_by from journal_entry_lines
 * UPDATED: Added POS transaction accounting processing
 */
export class AccountingService {
  /**
   * Generate reference number for journal entries
   */
  static generateReferenceNumber() {
    const timestamp = Date.now();
    const random = Math.floor(Math.random() * 1000).toString().padStart(3, '0');
    return `JE-${timestamp}-${random}`;
  }

  /**
   * Generate UUID for manual entries
   */
  static generateManualEntryUUID() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
      const r = Math.random() * 16 | 0;
      const v = c === 'x' ? r : (r & 0x3 | 0x8);
      return v.toString(16);
    });
  }

  /**
   * Process accounting for a POS transaction
   * @param {string} transactionId - POS transaction ID
   * @param {string} userId - User ID who initiated
   * @returns {Promise<Object>} Processing result
   */
  static async processPosAccounting(transactionId, userId) {
    const client = await getClient();

    try {
      const result = await client.query(
        `SELECT * FROM process_pos_accounting_safe($1, $2)`,
        [transactionId, userId]
      );

      if (!result.rows[0]?.success) {
        log.warn('⚠️ POS accounting not created', {
          transactionId,
          userId,
          reason: result.rows[0]?.message || 'Unknown database reason',
          success_flag: result.rows[0]?.success,
          timestamp: new Date().toISOString()
        });
      }

      return {
        success: result.rows[0]?.success === true,
        message: result.rows[0]?.message || 'Accounting processing completed',
        journalEntryId: result.rows[0]?.journal_entry_id || null,
        linesCreated: result.rows[0]?.lines_created || 0
      };

    } catch (error) {
      log.error('❌ Accounting processing error:', {
        transactionId,
        userId,
        error: error.message,
        stack: error.stack
      });

      return {
        success: false,
        message: `Accounting processing failed: ${error.message}`,
        journalEntryId: null,
        linesCreated: 0
      };
    } finally {
      client.release();
    }
  }

  /**
   * Repair missing accounting entries
   * @param {string} userId - User ID
   * @param {number} limit - Max transactions to process
   * @returns {Promise<Array>} Repair results
   */
  static async repairMissingAccounting(userId, limit = 100) {
    const client = await getClient();

    try {
      const result = await client.query(
        `SELECT * FROM repair_missing_pos_accounting($1, $2)`,
        [userId, limit]
      );

      return {
        success: true,
        message: `Processed ${result.rows.length} transactions`,
        transactions: result.rows
      };

    } catch (error) {
      log.error('Repair processing error:', error);
      return {
        success: false,
        message: `Repair failed: ${error.message}`,
        transactions: []
      };
    } finally {
      client.release();
    }
  }

  /**
   * Get accounting processing statistics
   * @param {string} businessId - Business ID
   * @returns {Promise<Object>} Statistics
   */
  static async getAccountingStats(businessId) {
    const client = await getClient();

    try {
      const result = await client.query(
        `SELECT * FROM get_accounting_processing_stats($1)`,
        [businessId]
      );

      return {
        success: true,
        stats: result.rows[0]
      };

    } catch (error) {
      log.error('Stats retrieval error:', error);
      return {
        success: false,
        message: `Failed to get stats: ${error.message}`,
        stats: null
      };
    } finally {
      client.release();
    }
  }

  /**
   * Create a journal entry with double-entry accounting
   * FIXED: Removed created_by from journal_entry_lines insert
   */
  static async createJournalEntry(entryData, userId, sharedClient = null) {
    const useExternalClient = sharedClient !== null;
    const client = sharedClient || await getClient();

    try {
      if (!useExternalClient) await client.query('BEGIN');

      // Validate that debits equal credits
      const totalDebits = entryData.lines
        .filter(line => line.line_type === 'debit')
        .reduce((sum, line) => sum + parseFloat(line.amount), 0);

      const totalCredits = entryData.lines
        .filter(line => line.line_type === 'credit')
        .reduce((sum, line) => sum + parseFloat(line.amount), 0);

      if (Math.abs(totalDebits - totalCredits) > 0.01) {
        throw new Error(`Debits (${totalDebits}) do not equal Credits (${totalCredits}) - GAAP violation`);
      }

      // Generate reference number
      const referenceNumber = this.generateReferenceNumber();

      // Handle reference_id for manual entries
      let referenceId = entryData.reference_id;

      if (!referenceId && entryData.reference_type === 'manual_entry') {
        referenceId = this.generateManualEntryUUID();
      }

      // Create journal entry
      const journalEntryResult = await client.query(
        `INSERT INTO journal_entries (
          business_id, description, journal_date, reference_number,
          reference_type, reference_id, total_amount, status, created_by
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        RETURNING *`,
        [
          entryData.business_id,
          entryData.description,
          entryData.journal_date || new Date(),
          referenceNumber,
          entryData.reference_type,
          referenceId,
          totalDebits,
          'posted',
          userId
        ]
      );

      const journalEntry = journalEntryResult.rows[0];

      // Create journal entry lines
      const journalEntryLines = [];
      for (const line of entryData.lines) {
        // Get account details
        const accountResult = await client.query(
          `SELECT id, account_code, account_name, account_type
           FROM chart_of_accounts
           WHERE business_id = $1 AND account_code = $2`,
          [entryData.business_id, line.account_code]
        );

        if (accountResult.rows.length === 0) {
          throw new Error(`Account not found: ${line.account_code} for business ${entryData.business_id}`);
        }

        const account = accountResult.rows[0];

        // FIXED (Migration 1522): journal_entry_lines now carries an
        // optional wallet_id so sync_wallet_balance_from_journal() no
        // longer has to guess which wallet an asset-side line belongs to
        // when multiple wallets share one gl_account_id (confirmed root
        // cause, Sep 2026 audit Part 2.4). Callers that don't pass
        // line.wallet_id are unaffected — defaults to NULL, trigger's
        // legacy fallback still applies to them until Phase 2 ships.
        const lineResult = await client.query(
          `INSERT INTO journal_entry_lines (
            journal_entry_id, business_id, account_id,
            line_type, amount, description, wallet_id
          ) VALUES ($1, $2, $3, $4, $5, $6, $7)
          RETURNING *`,
          [
            journalEntry.id,
            entryData.business_id,
            account.id,
            line.line_type,
            line.amount,
            line.description || '',
            line.wallet_id || null
          ]
        );

        journalEntryLines.push(lineResult.rows[0]);
      }

      // Audit log
      await auditLogger.logAction({
        businessId: entryData.business_id,
        userId,
        action: 'accounting.journal_entry.created',
        resourceType: 'journal_entry',
        resourceId: journalEntry.id,
        newValues: {
          description: journalEntry.description,
          total_amount: journalEntry.total_amount,
          line_count: journalEntryLines.length,
          reference_number: journalEntry.reference_number
        }
      });

      if (!useExternalClient) await client.query('COMMIT');

      return {
        journal_entry: journalEntry,
        lines: journalEntryLines,
        summary: {
          total_debits: totalDebits,
          total_credits: totalCredits,
          is_balanced: Math.abs(totalDebits - totalCredits) < 0.01
        }
      };

    } catch (error) {
      if (!useExternalClient) await client.query('ROLLBACK');
      log.error('Accounting service error creating journal entry:', error);
      throw error;
    } finally {
      if (!useExternalClient) client.release();
    }
  }

  /**
   * Get trial balance for a business
   */
  static async getTrialBalance(businessId, startDate, endDate) {
    const client = await getClient();

    try {
      const result = await client.query(
        `SELECT
          coa.account_code,
          coa.account_name,
          coa.account_type,
          COALESCE(SUM(CASE WHEN jel.line_type = 'debit' THEN jel.amount ELSE 0 END), 0) as total_debits,
          COALESCE(SUM(CASE WHEN jel.line_type = 'credit' THEN jel.amount ELSE 0 END), 0) as total_credits
         FROM chart_of_accounts coa
         LEFT JOIN journal_entry_lines jel ON coa.id = jel.account_id
         LEFT JOIN journal_entries je ON jel.journal_entry_id = je.id
         WHERE coa.business_id = $1
           AND coa.is_active = true
           AND ($2::timestamp IS NULL OR je.journal_date >= $2::date)
           AND ($3::timestamp IS NULL OR je.journal_date <= $3::date)
         GROUP BY coa.id, coa.account_code, coa.account_name, coa.account_type
         ORDER BY coa.account_code`,
        [businessId, startDate, endDate]
      );

      const totalDebits = result.rows.reduce((sum, row) => sum + parseFloat(row.total_debits), 0);
      const totalCredits = result.rows.reduce((sum, row) => sum + parseFloat(row.total_credits), 0);

      return {
        accounts: result.rows,
        summary: {
          total_debits: totalDebits,
          total_credits: totalCredits,
          is_balanced: Math.abs(totalDebits - totalCredits) < 0.01
        },
        period: {
          start_date: startDate,
          end_date: endDate
        }
      };

    } catch (error) {
      log.error('Accounting service error getting trial balance:', error);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Get general ledger for an account
   */
  static async getGeneralLedger(businessId, accountCode, startDate, endDate) {
    const client = await getClient();

    try {
      // Get account details
      const accountResult = await client.query(
        `SELECT * FROM chart_of_accounts
         WHERE business_id = $1 AND account_code = $2`,
        [businessId, accountCode]
      );

      if (accountResult.rows.length === 0) {
        throw new Error(`Account not found: ${accountCode} for business ${businessId}`);
      }

      const account = accountResult.rows[0];

      // Get ledger entries
      const ledgerResult = await client.query(
        `SELECT
          jel.id as journal_entry_line_id,
          jel.amount,
          jel.line_type,
          jel.description as line_description,
          jel.created_at,
          je.description as journal_description,
          je.reference_type,
          je.reference_id,
          je.journal_date,
          je.reference_number
         FROM journal_entry_lines jel
         JOIN journal_entries je ON jel.journal_entry_id = je.id
         WHERE jel.business_id = $1
           AND jel.account_id = $2
           AND je.voided_at IS NULL
           AND ($3::timestamp IS NULL OR je.journal_date >= $3::date)
           AND ($4::timestamp IS NULL OR je.journal_date <= $4::date)
         ORDER BY je.journal_date, jel.created_at`,
        [businessId, account.id, startDate, endDate]
      );

      // Calculate running balance
      let runningBalance = 0;
      const ledgerWithBalance = ledgerResult.rows.map(entry => {
        const isDebitAccount = ['asset', 'expense'].includes(account.account_type);

        if (isDebitAccount) {
          runningBalance += entry.line_type === 'debit' ? parseFloat(entry.amount) : -parseFloat(entry.amount);
        } else {
          runningBalance += entry.line_type === 'credit' ? parseFloat(entry.amount) : -parseFloat(entry.amount);
        }

        return {
          ...entry,
          running_balance: runningBalance,
          debit_amount: entry.line_type === 'debit' ? entry.amount : 0,
          credit_amount: entry.line_type === 'credit' ? entry.amount : 0
        };
      });

      return {
        account: account,
        ledger_entries: ledgerWithBalance,
        period: {
          start_date: startDate,
          end_date: endDate
        },
        ending_balance: runningBalance
      };

    } catch (error) {
      log.error('Accounting service error getting general ledger:', error);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Get journal entries with lines
   */
  static async getJournalEntries(businessId, filters = {}) {
    const client = await getClient();

    try {
      // Build query for journal entries
      let query =
        `SELECT je.*, u.full_name as created_by_name
        FROM journal_entries je
        LEFT JOIN users u ON je.created_by = u.id
        WHERE je.business_id = $1`;

      const params = [businessId];
      let paramCount = 1;

      if (filters.start_date) {
        paramCount++;
        query += ` AND je.journal_date >= $${paramCount}::date`;
        params.push(new Date(filters.start_date));
      }

      if (filters.end_date) {
        paramCount++;
        query += ` AND je.journal_date <= $${paramCount}::date`;
        params.push(new Date(filters.end_date));
      }

      if (filters.reference_type) {
        paramCount++;
        query += ` AND je.reference_type = $${paramCount}`;
        params.push(filters.reference_type);
      }

      if (filters.status) {
        paramCount++;
        query += ` AND je.status = $${paramCount}`;
        params.push(filters.status);
      }

      // Get total count
      const countQuery = query.replace(
        'SELECT je.*, u.full_name as created_by_name',
        'SELECT COUNT(*) as total'
      );

      const countResult = await client.query(countQuery, params);
      const total = parseInt(countResult.rows[0].total);

      // Add ordering and pagination
      query += ' ORDER BY je.journal_date DESC, je.created_at DESC';

      const limit = filters.limit || 50;
      const page = filters.page || 1;
      const offset = (page - 1) * limit;

      query += ` LIMIT $${paramCount + 1} OFFSET $${paramCount + 2}`;
      params.push(limit);
      params.push(offset);

      // Get entries
      const entriesResult = await client.query(query, params);

      // Get lines for each entry
      const entriesWithLines = await Promise.all(
        entriesResult.rows.map(async (entry) => {
          const linesResult = await client.query(
            `SELECT
              jel.*,
              coa.account_code,
              coa.account_name,
              coa.account_type
             FROM journal_entry_lines jel
             JOIN chart_of_accounts coa ON jel.account_id = coa.id
             WHERE jel.journal_entry_id = $1 AND jel.business_id = $2
             ORDER BY
               CASE WHEN jel.line_type = 'debit' THEN 0 ELSE 1 END,
               coa.account_code`,
            [entry.id, businessId]
          );

          const totalDebits = linesResult.rows
            .filter(line => line.line_type === 'debit')
            .reduce((sum, line) => sum + parseFloat(line.amount), 0);

          const totalCredits = linesResult.rows
            .filter(line => line.line_type === 'credit')
            .reduce((sum, line) => sum + parseFloat(line.amount), 0);

          return {
            ...entry,
            lines: linesResult.rows,
            line_count: linesResult.rows.length,
            total_debits: totalDebits,
            total_credits: totalCredits,
            is_balanced: Math.abs(totalDebits - totalCredits) < 0.01
          };
        })
      );

      return {
        entries: entriesWithLines,
        pagination: {
          page,
          limit,
          total,
          pages: Math.ceil(total / limit)
        }
      };

    } catch (error) {
      log.error('Accounting service error getting journal entries:', error);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Get profit and loss statement - FIXED VERSION
   */
  static async getProfitLoss(businessId, startDate, endDate) {
    const client = await getClient();

    try {
      // Calculate revenue (account codes 4000-4999, credit entries)
      const revenueQuery =
        `SELECT
          ca.account_code,
          ca.account_name,
          SUM(jel.amount) as amount
        FROM journal_entry_lines jel
        JOIN journal_entries je ON jel.journal_entry_id = je.id
        JOIN chart_of_accounts ca ON jel.account_id = ca.id
        WHERE je.business_id = $1
          AND je.journal_date BETWEEN $2::date AND $3::date
          AND ca.account_code BETWEEN '4000' AND '4999'
          AND jel.line_type = 'credit'
          AND je.status = 'posted'
          AND je.voided_at IS NULL
        GROUP BY ca.account_code, ca.account_name
        ORDER BY ca.account_code`;

      // Calculate COGS (account code 5100 ONLY, debit entries)
      const cogsQuery =
        `SELECT
          ca.account_code,
          ca.account_name,
          SUM(jel.amount) as amount
        FROM journal_entry_lines jel
        JOIN journal_entries je ON jel.journal_entry_id = je.id
        JOIN chart_of_accounts ca ON jel.account_id = ca.id
        WHERE je.business_id = $1
          AND je.journal_date BETWEEN $2::date AND $3::date
          AND ca.account_code = '5100'  -- FIXED: Only 5100!
          AND jel.line_type = 'debit'
          AND je.status = 'posted'
          AND je.voided_at IS NULL
        GROUP BY ca.account_code, ca.account_name
        ORDER BY ca.account_code`;

      // Calculate Operating Expenses (account codes 5200-5999, debit entries)
      const operatingExpensesQuery =
        `SELECT
          ca.account_code,
          ca.account_name,
          SUM(jel.amount) as amount
        FROM journal_entry_lines jel
        JOIN journal_entries je ON jel.journal_entry_id = je.id
        JOIN chart_of_accounts ca ON jel.account_id = ca.id
        WHERE je.business_id = $1
          AND je.journal_date BETWEEN $2::date AND $3::date
          AND ca.account_code BETWEEN '5200' AND '5999'  -- FIXED: 5200-5999
          AND ca.account_code != '5100'  -- Exclude COGS
          AND jel.line_type = 'debit'
          AND je.status = 'posted'
          AND je.voided_at IS NULL
        GROUP BY ca.account_code, ca.account_name
        ORDER BY ca.account_code`;

      // Get counts for metadata
      const countsQuery =
        `SELECT
          COUNT(DISTINCT je.id) as journal_entry_count,
          COUNT(DISTINCT pt.id) as transaction_count
        FROM journal_entries je
        LEFT JOIN pos_transactions pt ON je.reference_id = pt.id::text
          AND je.reference_type = 'pos_transaction'
        WHERE je.business_id = $1
          AND je.journal_date BETWEEN $2::date AND $3::date
          AND je.status = 'posted'
          AND je.voided_at IS NULL`;

      const [revenueResult, cogsResult, operatingExpensesResult, countsResult] = await Promise.all([
        client.query(revenueQuery, [businessId, startDate, endDate]),
        client.query(cogsQuery, [businessId, startDate, endDate]),
        client.query(operatingExpensesQuery, [businessId, startDate, endDate]),
        client.query(countsQuery, [businessId, startDate, endDate])
      ]);

      const totalRevenue = revenueResult.rows.reduce((sum, row) => sum + parseFloat(row.amount), 0);
      const totalCOGS = cogsResult.rows.reduce((sum, row) => sum + parseFloat(row.amount), 0);
      const totalOperatingExpenses = operatingExpensesResult.rows.reduce((sum, row) => sum + parseFloat(row.amount), 0);

      const grossProfit = totalRevenue - totalCOGS;
      const grossMargin = totalRevenue > 0 ? (grossProfit / totalRevenue) : 0;

      const netProfit = grossProfit - totalOperatingExpenses;
      const netMargin = totalRevenue > 0 ? (netProfit / totalRevenue) : 0;

      return {
        period: {
          start_date: startDate,
          end_date: endDate
        },
        revenue: {
          total: totalRevenue,
          breakdown: revenueResult.rows.map(row => ({
            account_code: row.account_code,
            account_name: row.account_name,
            amount: parseFloat(row.amount)
          }))
        },
        cogs: {
          total: totalCOGS,
          breakdown: cogsResult.rows.map(row => ({
            account_code: row.account_code,
            account_name: row.account_name,
            amount: parseFloat(row.amount)
          }))
        },
        operating_expenses: {
          total: totalOperatingExpenses,
          breakdown: operatingExpensesResult.rows.map(row => ({
            account_code: row.account_code,
            account_name: row.account_name,
            amount: parseFloat(row.amount)
          }))
        },
        gross_profit: grossProfit,
        gross_margin: grossMargin,
        net_profit: netProfit,
        net_margin: netMargin,
        _metadata: {
          journal_entry_count: parseInt(countsResult.rows[0]?.journal_entry_count) || 0,
          transaction_count: parseInt(countsResult.rows[0]?.transaction_count) || 0,
          data_source: 'accounting_journal_entries'
        }
      };

    } catch (error) {
      log.error('Accounting service error getting profit loss:', error);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Create journal entry for inventory purchase
   *
   * FIXED (v23.0 Step B): previously hardcoded reference_type = 'purchase_order'
   * unconditionally, and fabricated a UUID for reference_id whenever no
   * purchase_order_id was supplied — even though both inventoryService and
   * inventoryAccountingService now call this with an explicit reference_type
   * and a possibly-null PO id.
   *
   * Now:
   *   - reference_type is taken from the caller's declaration, defaulting to
   *     'inventory_purchase_adhoc' if the caller didn't assert 'purchase_order'
   *     with a real PO id. journal_entries.reference_type no longer lies about
   *     a PO that never existed.
   *   - reference_id uses the real PO id when one exists. For ad-hoc purchases
   *     journal_entries.reference_id is NOT NULL, so a UUID is still generated
   *     — but the reference_type now honestly labels it as inventory_purchase_adhoc
   *     instead of purchase_order.
   *
   * This keeps the (business_id, reference_type, reference_id) unique constraint
   * working correctly: real POs and ad-hoc purchases land in separate
   * reference_type buckets, so no collision is possible between an ad-hoc
   * UUID and a real PO id.
   */
  static async createJournalEntryForInventoryPurchase(purchaseData, userId, sharedClient = null) {
    // ── Reference-type resolution ──────────────────────────────────────────
    // A real PO is only asserted when the caller explicitly declared
    // reference_type === 'purchase_order' AND supplied a non-null PO id.
    // Everything else is honestly labeled 'inventory_purchase_adhoc'.
    const isRealPO =
      purchaseData.reference_type === 'purchase_order' &&
      !!purchaseData.purchase_order_id;

    const effectiveReferenceType = isRealPO
      ? 'purchase_order'
      : 'inventory_purchase_adhoc';

    // journal_entries.reference_id is NOT NULL. Real PO id when present;
    // otherwise a UUID — which the reference_type now honestly labels as
    // an ad-hoc inventory purchase rather than a PO.
    const effectiveReferenceId = purchaseData.purchase_order_id
      || this.generateManualEntryUUID();

    const journalEntryData = {
      business_id: purchaseData.business_id,
      description: `Inventory Purchase${purchaseData.purchase_order_id ? ` (PO: ${purchaseData.purchase_order_id})` : ''}`,
      journal_date: new Date(),
      reference_type: effectiveReferenceType,
      reference_id: effectiveReferenceId,
      lines: [
        {
          account_code: '1300',
          description: `Purchase: ${purchaseData.quantity} units @ ${purchaseData.unit_cost}`,
          amount: purchaseData.total_amount,
          line_type: 'debit'
        }
      ]
    };

    const paymentAccountMap = {
      cash: '1110',
      bank: '1120',
      mobile_money: '1130'
    };

    const creditAccountCode = paymentAccountMap[purchaseData.payment_method] || '2100';
    const creditDescription = purchaseData.payment_method && paymentAccountMap[purchaseData.payment_method]
      ? `${purchaseData.payment_method.replace('_', ' ')} payment for inventory purchase`
      : 'Payable for inventory purchase';

    journalEntryData.lines.push({
      account_code: creditAccountCode,
      description: creditDescription,
      amount: purchaseData.total_amount,
      line_type: 'credit'
    });

    return await this.createJournalEntry(journalEntryData, userId, sharedClient);
  }
}
