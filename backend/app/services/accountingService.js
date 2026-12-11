// File: backend/app/services/accountingService.js
import crypto from 'node:crypto';
import { getClient } from '../utils/database.js';
import { auditLogger } from '../utils/auditLogger.js';
import { log } from '../utils/logger.js';

/**
 * GAAP-COMPLIANT ACCOUNTING SERVICE
 * FIXED: Schema mismatch - removed created_by from journal_entry_lines
 * UPDATED: Added POS transaction accounting processing
 * STEP 1 (v29.0, F-10 / F-13): createJournalEntry hardened (exact-cent balance,
 * active-account check, posted_at, business-local date, collision-safe
 * reference, deterministic line order, named errors); getProfitLoss nets
 * contra-revenue.
 */

// ---------------------------------------------------------------------------
// Named, HTTP-mappable accounting error.
// `code` is a stable string for clients/tests; `status` is the HTTP status the
// controller layer should use (Step 6 teaches the global error handler to read
// it; until then the handler still flattens everything to 500).
// NOTE: pg errors keep their own numeric-string codes ('23505' etc.) and are
// never wrapped unless explicitly mapped below, so existing `error.code ===
// '23505'` checks in callers keep working.
// ---------------------------------------------------------------------------
export class AccountingError extends Error {
  constructor(code, message, status = 422, details = null) {
    super(message);
    this.name = 'AccountingError';
    this.code = code;
    this.status = status;
    if (details) this.details = details;
  }
}

// numeric(15,2) ceiling: 9,999,999,999,999.99 expressed in cents.
const MAX_CENTS = 999999999999999n;

/**
 * Parse a money value to integer cents using decimal-string arithmetic, so the
 * result matches what PostgreSQL's numeric(15,2) would store:
 * round half away from zero on the third decimal digit. No binary floats are
 * involved (1.005 -> 101 cents, 0.1 + 0.2 -> 30 cents).
 */
function toCents(value, label) {
  let text;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new AccountingError('INVALID_AMOUNT', `${label}: amount is not a finite number`);
    }
    text = /e/i.test(String(value)) ? value.toFixed(8) : String(value);
  } else if (typeof value === 'string') {
    text = value.trim();
  } else {
    throw new AccountingError('INVALID_AMOUNT', `${label}: amount is missing or not a number`);
  }

  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) {
    throw new AccountingError('INVALID_AMOUNT', `${label}: amount "${text}" must be a positive decimal number`);
  }

  const fraction = match[2] ?? '';
  let cents = BigInt(match[1]) * 100n + BigInt((fraction + '00').slice(0, 2));
  if (fraction.length > 2 && fraction.charCodeAt(2) >= 53) cents += 1n; // third digit >= '5'

  if (cents <= 0n) {
    throw new AccountingError('INVALID_AMOUNT', `${label}: amount must be greater than zero`);
  }
  if (cents > MAX_CENTS) {
    throw new AccountingError('AMOUNT_TOO_LARGE', `${label}: amount exceeds the ledger maximum of 9,999,999,999,999.99`);
  }
  return cents;
}

function formatCents(cents) {
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`;
}

/**
 * Pure validation + normalisation. Runs BEFORE any pool connection is taken,
 * so a malformed entry costs nothing and can leave nothing behind.
 */
function prepareEntry(entryData) {
  if (!entryData || typeof entryData !== 'object') {
    throw new AccountingError('INVALID_ENTRY', 'Journal entry data is required');
  }
  if (!entryData.business_id) {
    throw new AccountingError('INVALID_ENTRY', 'business_id is required');
  }
  if (!Array.isArray(entryData.lines) || entryData.lines.length === 0) {
    throw new AccountingError('INVALID_ENTRY', 'A journal entry needs at least one debit and one credit line');
  }

  let debitCents = 0n;
  let creditCents = 0n;

  const lines = entryData.lines.map((line, i) => {
    const label = `Line ${i + 1}`;
    if (!line || (line.line_type !== 'debit' && line.line_type !== 'credit')) {
      throw new AccountingError('INVALID_LINE_TYPE', `${label}: line_type must be 'debit' or 'credit'`);
    }
    if (line.account_code === undefined || line.account_code === null || String(line.account_code).trim() === '') {
      throw new AccountingError('INVALID_ACCOUNT', `${label}: account_code is required`);
    }
    const cents = toCents(line.amount, label);
    if (line.line_type === 'debit') debitCents += cents;
    else creditCents += cents;

    return {
      account_code: String(line.account_code).trim(),
      line_type: line.line_type,
      cents,
      description: line.description || '',
      wallet_id: line.wallet_id || null
    };
  });

  if (debitCents !== creditCents) {
    throw new AccountingError(
      'UNBALANCED_ENTRY',
      `Debits (${formatCents(debitCents)}) do not equal Credits (${formatCents(creditCents)}) - GAAP violation`,
      422,
      { total_debits: formatCents(debitCents), total_credits: formatCents(creditCents) }
    );
  }

  return { lines, totalCents: debitCents };
}

// ---------------------------------------------------------------------------
// Dates. The database date is Asia/Dubai and journal_entries rejects
// journal_date > CURRENT_DATE. A business's own "today" is derived from
// businesses.timezone and clamped so it can never exceed the database's today.
// ---------------------------------------------------------------------------
function validTimeZone(timeZone) {
  if (!timeZone || typeof timeZone !== 'string') return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return timeZone;
  } catch {
    return null;
  }
}

function dateInTimeZone(instant, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(instant);
  const pick = (type) => parts.find((p) => p.type === type).value;
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

/**
 * Rules:
 *  - no date given            -> business-local today, clamped to the DB's today
 *  - Date instance (an instant, e.g. new Date()) -> its business-local date,
 *                                clamped to the DB's today
 *  - 'YYYY-MM-DD...' string   -> that exact calendar date; rejected if it is
 *                                after the DB's today (JOURNAL_DATE_IN_FUTURE)
 * Callers that intentionally back-date must pass a 'YYYY-MM-DD' string, not a
 * Date object.
 */
function resolveJournalDate(requested, timeZone, dbToday) {
  const localToday = timeZone ? dateInTimeZone(new Date(), timeZone) : dbToday;
  const defaultDate = localToday < dbToday ? localToday : dbToday;

  if (requested === undefined || requested === null || requested === '') return defaultDate;

  if (requested instanceof Date) {
    if (Number.isNaN(requested.getTime())) {
      throw new AccountingError('INVALID_DATE', 'journal_date is not a valid date');
    }
    const local = timeZone ? dateInTimeZone(requested, timeZone) : dbToday;
    return local > dbToday ? dbToday : local;
  }

  if (typeof requested === 'string') {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(requested.trim());
    if (!m) throw new AccountingError('INVALID_DATE', `journal_date "${requested}" must be YYYY-MM-DD`);
    const probe = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    if (
      probe.getUTCFullYear() !== Number(m[1]) ||
      probe.getUTCMonth() !== Number(m[2]) - 1 ||
      probe.getUTCDate() !== Number(m[3])
    ) {
      throw new AccountingError('INVALID_DATE', `journal_date "${requested}" is not a real calendar date`);
    }
    const exact = `${m[1]}-${m[2]}-${m[3]}`;
    if (exact > dbToday) {
      throw new AccountingError('JOURNAL_DATE_IN_FUTURE', `journal_date ${exact} is in the future (today is ${dbToday})`);
    }
    return exact;
  }

  throw new AccountingError('INVALID_DATE', 'journal_date must be a Date or a YYYY-MM-DD string');
}

// ---------------------------------------------------------------------------
// Database error translation. Only RAISE EXCEPTION errors (SQLSTATE P0001) are
// mapped; everything else (23505 unique violations, 23514 checks, ...) passes
// through untouched so callers that inspect error.code keep working.
//
// PERIOD_LOCK_PATTERN matches the current plain-text message from
// check_period_lock_before_journal AND the 'PERIOD_LOCKED:' prefix migration
// 1531 will add. Verify it against the live function text (see handover).
// ---------------------------------------------------------------------------
const PERIOD_LOCK_PATTERN = /PERIOD_LOCKED|period.*(closed|locked)|(closed|locked).*period/i;
const WALLET_ERROR_PATTERN = /\b(WALLET_MISMATCH|AMBIGUOUS_WALLET)\b/;

function translateDatabaseError(err) {
  if (err instanceof AccountingError) return err;
  if (!err || err.code !== 'P0001') return err;

  const message = String(err.message || '');
  let mapped = null;

  const wallet = WALLET_ERROR_PATTERN.exec(message);
  if (wallet) mapped = new AccountingError(wallet[1], message, 422);
  else if (PERIOD_LOCK_PATTERN.test(message)) mapped = new AccountingError('PERIOD_LOCKED', message, 409);

  if (!mapped) return err;
  mapped.cause = err;
  return mapped;
}

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

export class AccountingService {
  /**
   * Generate reference number for journal entries: JE-YYYYMMDD-<8 hex>.
   * Random part is crypto-strength (the old Date.now()+3 digits could collide
   * under concurrency and would break the planned unique index, migration 1529).
   */
  static generateReferenceNumber(journalDate = null) {
    const datePart = (journalDate || new Date().toISOString().slice(0, 10)).replace(/-/g, '');
    return `JE-${datePart}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  }

  /**
   * Generate UUID for manual entries
   */
  static generateManualEntryUUID() {
    return crypto.randomUUID();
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
   * Create a journal entry with double-entry accounting.
   *
   * STEP 1 HARDENING (v29.0, F-13):
   *  - validation is pure and runs before any connection is taken
   *  - debits and credits compared EXACTLY in integer cents (no 0.01 tolerance);
   *    amounts are stored as the same cent-exact strings that were validated
   *  - every account must exist AND be active
   *  - posted_at is set (status is 'posted' on insert)
   *  - reference_number: JE-YYYYMMDD-<8 hex>
   *  - journal_date: business-local date (businesses.timezone), future rejected
   *  - lines inserted in account-id order so concurrent entries lock
   *    chart_of_accounts rows (trg_update_account_balance) in the same order
   *  - period-lock and wallet-trigger exceptions become named AccountingErrors
   *  - audit row is written after COMMIT (own-transaction case), so a rolled
   *    back entry never leaves a false audit record
   *
   * Return shape is unchanged: { journal_entry, lines, summary }. `lines` is
   * returned in the caller's original order. Unique violations (23505) pass
   * through untouched.
   *
   * FIXED (Migration 1524): journal_entry_lines carries an optional wallet_id so
   * sync_wallet_balance_from_journal() never has to guess which wallet an
   * asset-side line belongs to when several wallets share one GL account.
   */
  static async createJournalEntry(entryData, userId, sharedClient = null) {
    // 1. Pure validation: no pool connection, no BEGIN, no query.
    const prepared = prepareEntry(entryData);

    let referenceId = entryData.reference_id;
    if (!referenceId && entryData.reference_type === 'manual_entry') {
      referenceId = AccountingService.generateManualEntryUUID();
    }
    if (!referenceId) {
      throw new AccountingError(
        'INVALID_REFERENCE',
        'reference_id is required (journal_entries.reference_id is NOT NULL)'
      );
    }

    const ownsTransaction = !sharedClient;
    const client = ownsTransaction ? await getClient() : sharedClient;
    let created;

    try {
      if (ownsTransaction) await client.query('BEGIN');

      // 2. Business-local posting date.
      const context = (await client.query(
        `SELECT to_char(CURRENT_DATE, 'YYYY-MM-DD') AS db_today,
                (SELECT timezone FROM businesses WHERE id = $1) AS tz`,
        [entryData.business_id]
      )).rows[0];

      const timeZone = validTimeZone(context.tz);
      if (!timeZone) {
        log.warn('createJournalEntry: business timezone missing or invalid, using database date', {
          businessId: entryData.business_id,
          timezone: context.tz ?? null
        });
      }
      const journalDate = resolveJournalDate(entryData.journal_date, timeZone, context.db_today);

      // 3. Resolve every account in one query; all must exist and be active.
      const codes = [...new Set(prepared.lines.map((l) => l.account_code))];
      const accountResult = await client.query(
        `SELECT id, account_code, account_name, account_type, is_active
           FROM chart_of_accounts
          WHERE business_id = $1 AND account_code = ANY($2::text[])`,
        [entryData.business_id, codes]
      );
      const accountsByCode = new Map(accountResult.rows.map((a) => [a.account_code, a]));

      for (const code of codes) {
        const account = accountsByCode.get(code);
        if (!account) {
          throw new AccountingError(
            'ACCOUNT_NOT_FOUND',
            `Account not found: ${code} for business ${entryData.business_id}`
          );
        }
        if (account.is_active === false) {
          throw new AccountingError(
            'ACCOUNT_INACTIVE',
            `Account ${code} (${account.account_name}) is inactive for business ${entryData.business_id}`
          );
        }
      }

      // 4. Header. status 'posted' + posted_at together.
      const referenceNumber = AccountingService.generateReferenceNumber(journalDate);
      let journalEntry;
      try {
        const headerResult = await client.query(
          `INSERT INTO journal_entries (
             business_id, description, journal_date, reference_number,
             reference_type, reference_id, total_amount, status, posted_at, created_by
           ) VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, NOW(), $9)
           RETURNING *`,
          [
            entryData.business_id,
            entryData.description,
            journalDate,
            referenceNumber,
            entryData.reference_type,
            referenceId,
            formatCents(prepared.totalCents),
            'posted',
            userId
          ]
        );
        journalEntry = headerResult.rows[0];
      } catch (err) {
        throw translateDatabaseError(err);
      }

      // 5. Lines, inserted in account-id order (deterministic lock order).
      const ordered = prepared.lines
        .map((line, index) => ({ ...line, index, account: accountsByCode.get(line.account_code) }))
        .sort((a, b) => {
          if (a.account.id < b.account.id) return -1;
          if (a.account.id > b.account.id) return 1;
          return a.index - b.index;
        });

      const insertedByIndex = new Array(prepared.lines.length);
      for (const line of ordered) {
        try {
          const lineResult = await client.query(
            `INSERT INTO journal_entry_lines (
               journal_entry_id, business_id, account_id,
               line_type, amount, description, wallet_id
             ) VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING *`,
            [
              journalEntry.id,
              entryData.business_id,
              line.account.id,
              line.line_type,
              formatCents(line.cents),
              line.description,
              line.wallet_id
            ]
          );
          insertedByIndex[line.index] = lineResult.rows[0];
        } catch (err) {
          throw translateDatabaseError(err);
        }
      }

      if (ownsTransaction) await client.query('COMMIT');

      const total = Number(prepared.totalCents) / 100;
      created = {
        journal_entry: journalEntry,
        lines: insertedByIndex,
        summary: {
          total_debits: total,
          total_credits: total,
          is_balanced: true
        }
      };

    } catch (error) {
      if (ownsTransaction) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          log.error('Accounting service: ROLLBACK failed', rollbackError);
        }
      }
      log.error('Accounting service error creating journal entry:', error);
      throw error;
    } finally {
      if (ownsTransaction) client.release();
    }

    // 6. Audit after the entry is durable (own-transaction case). With a shared
    // client the caller still owns COMMIT/ROLLBACK, so this runs before it; the
    // audit logger uses its own connection and swallows its own errors (F-59).
    try {
      await auditLogger.logAction({
        businessId: entryData.business_id,
        userId,
        action: 'accounting.journal_entry.created',
        resourceType: 'journal_entry',
        resourceId: created.journal_entry.id,
        newValues: {
          description: created.journal_entry.description,
          total_amount: created.journal_entry.total_amount,
          line_count: created.lines.length,
          reference_number: created.journal_entry.reference_number
        }
      });
    } catch (auditError) {
      log.error('Accounting service: audit log failed (entry is saved)', auditError);
    }

    return created;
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
   * Get profit and loss statement.
   *
   * STEP 1 (v29.0, F-10): every section is now NET per account.
   *  - Revenue (4000-4999) = credits - debits. Contra-revenue (discounts
   *    4110-4113, returns 4150) therefore REDUCES revenue instead of being
   *    ignored. Restock fees (4160) and service revenue (4200) stay credits.
   *  - COGS (5100) and operating expenses (5200-5999) = debits - credits, so
   *    a refund's COGS reversal (credit to 5100) now reduces COGS.
   * Accounts that net to exactly zero are omitted from the breakdown.
   */
  static async getProfitLoss(businessId, startDate, endDate) {
    const client = await getClient();

    try {
      // Revenue: credits minus debits (contra-revenue reduces it)
      const revenueQuery =
        `SELECT
          ca.account_code,
          ca.account_name,
          SUM(CASE WHEN jel.line_type = 'credit' THEN jel.amount ELSE -jel.amount END) as amount
        FROM journal_entry_lines jel
        JOIN journal_entries je ON jel.journal_entry_id = je.id
        JOIN chart_of_accounts ca ON jel.account_id = ca.id
        WHERE je.business_id = $1
          AND je.journal_date BETWEEN $2::date AND $3::date
          AND ca.account_code BETWEEN '4000' AND '4999'
          AND je.status = 'posted'
          AND je.voided_at IS NULL
        GROUP BY ca.account_code, ca.account_name
        HAVING SUM(CASE WHEN jel.line_type = 'credit' THEN jel.amount ELSE -jel.amount END) <> 0
        ORDER BY ca.account_code`;

      // COGS (account code 5100 ONLY): debits minus credits
      const cogsQuery =
        `SELECT
          ca.account_code,
          ca.account_name,
          SUM(CASE WHEN jel.line_type = 'debit' THEN jel.amount ELSE -jel.amount END) as amount
        FROM journal_entry_lines jel
        JOIN journal_entries je ON jel.journal_entry_id = je.id
        JOIN chart_of_accounts ca ON jel.account_id = ca.id
        WHERE je.business_id = $1
          AND je.journal_date BETWEEN $2::date AND $3::date
          AND ca.account_code = '5100'
          AND je.status = 'posted'
          AND je.voided_at IS NULL
        GROUP BY ca.account_code, ca.account_name
        HAVING SUM(CASE WHEN jel.line_type = 'debit' THEN jel.amount ELSE -jel.amount END) <> 0
        ORDER BY ca.account_code`;

      // Operating expenses (5200-5999): debits minus credits
      const operatingExpensesQuery =
        `SELECT
          ca.account_code,
          ca.account_name,
          SUM(CASE WHEN jel.line_type = 'debit' THEN jel.amount ELSE -jel.amount END) as amount
        FROM journal_entry_lines jel
        JOIN journal_entries je ON jel.journal_entry_id = je.id
        JOIN chart_of_accounts ca ON jel.account_id = ca.id
        WHERE je.business_id = $1
          AND je.journal_date BETWEEN $2::date AND $3::date
          AND ca.account_code BETWEEN '5200' AND '5999'
          AND je.status = 'posted'
          AND je.voided_at IS NULL
        GROUP BY ca.account_code, ca.account_name
        HAVING SUM(CASE WHEN jel.line_type = 'debit' THEN jel.amount ELSE -jel.amount END) <> 0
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

      const totalRevenue = round2(revenueResult.rows.reduce((sum, row) => sum + parseFloat(row.amount), 0));
      const totalCOGS = round2(cogsResult.rows.reduce((sum, row) => sum + parseFloat(row.amount), 0));
      const totalOperatingExpenses = round2(operatingExpensesResult.rows.reduce((sum, row) => sum + parseFloat(row.amount), 0));

      const grossProfit = round2(totalRevenue - totalCOGS);
      const grossMargin = totalRevenue > 0 ? (grossProfit / totalRevenue) : 0;

      const netProfit = round2(grossProfit - totalOperatingExpenses);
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
      line_type: 'credit',
      wallet_id: purchaseData.wallet_id ?? null           // NEW
    });

    return await this.createJournalEntry(journalEntryData, userId, sharedClient);
  }
}
