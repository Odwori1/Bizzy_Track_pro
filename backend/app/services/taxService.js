// File: backend/app/services/taxService.js
import { getClient } from '../utils/database.js';
import { log } from '../utils/logger.js';

/**
 * TAX SERVICE - Core tax calculation logic
 * Uses the verified PostgreSQL calculate_item_tax function
 *
 * STEP 3 (v29.0, F-23 / F-53 / F-54 / F-52), all backward compatible:
 *  - excludeWithholding (default false): when true the 9-argument database
 *    function (migration 1527b) is used and the result is VAT, never
 *    withholding. Sales INVOICES pass true (decision D4-A). Every other caller
 *    keeps today's behaviour because the default is false and the existing
 *    8-argument function is called exactly as before.
 *  - client (optional): run on the caller's connection/transaction instead of
 *    opening a second pool connection (F-52). The caller keeps ownership.
 *  - a business with no country is an ERROR (TAX_COUNTRY_MISSING), no longer a
 *    silent 'UG' (F-23). An unknown business is BUSINESS_NOT_FOUND.
 *  - taxId / taxTypeId now come from the real column tax_type_id (the old code
 *    read tax.tax_id, which does not exist, so it was always undefined) (F-54).
 *  - errors carry a stable .code and .status (422) instead of only a message.
 *
 * NOT changed here (needs the invoice code, Step 4): getTaxRate still uses the
 * hardcoded test business; runTestScenarios is a developer helper.
 */
export class TaxService {
  /**
   * Calculate tax for a single line item
   */
  static async calculateItemTax(params) {
    const {
      businessId,
      countryCode,  // optional: taken from the business when omitted
      productCategory,
      amount,
      transactionType = 'sale',
      customerType = 'company',
      isExempt = false,
      transactionDate,
      excludeWithholding = false,
      client: sharedClient = null
    } = params;

    const ownsClient = !sharedClient;
    const client = sharedClient || await getClient();

    try {
      // ✅ FIX: Convert transactionDate to date-only string for PostgreSQL function
      const transactionDateForDB = this.parseAsDateOnly(transactionDate);

      // Country: use the one supplied, otherwise the business's own. No silent default.
      let businessCountry = countryCode;
      if (!businessCountry) {
        const businessQuery = await client.query(
          `SELECT b.country_code, b.currency, b.name as business_name
             FROM businesses b
            WHERE b.id = $1`,
          [businessId]
        );

        if (businessQuery.rows.length === 0) {
          throw Object.assign(new Error(`Business not found: ${businessId}`), {
            code: 'BUSINESS_NOT_FOUND', status: 422
          });
        }

        const business = businessQuery.rows[0];
        if (!business.country_code) {
          throw Object.assign(
            new Error(`Business ${businessId} has no country set; tax cannot be calculated`),
            { code: 'TAX_COUNTRY_MISSING', status: 422 }
          );
        }
        businessCountry = business.country_code;

        log.debug('Retrieved country from business', {
          businessId,
          country: businessCountry,
          businessName: business.business_name,
          currency: business.currency
        });
      }

      // Existing callers: the original 8-argument call, byte-for-byte the same behaviour.
      // VAT-only callers: the 9-argument form from migration 1527b.
      const baseValues = [
        businessId,
        businessCountry,
        productCategory,
        parseFloat(amount),
        transactionType,
        customerType,
        isExempt,
        transactionDateForDB
      ];

      const query = excludeWithholding
        ? `SELECT * FROM calculate_item_tax($1, $2, $3, $4, $5, $6, $7, $8, true)`
        : `SELECT * FROM calculate_item_tax($1, $2, $3, $4, $5, $6, $7, $8)`;

      log.debug('Calculating tax for item', {
        businessId,
        country: businessCountry,
        productCategory,
        amount,
        excludeWithholding,
        transactionDate: transactionDateForDB
      });

      const result = await client.query(query, baseValues);

      if (result.rows.length === 0) {
        throw new Error('No tax result returned from database');
      }

      const tax = result.rows[0];

      log.debug('Tax calculation successful', {
        taxCode: tax.tax_type_code,
        taxRate: tax.tax_rate,
        taxAmount: tax.tax_amount,
        isWithholding: tax.is_withholding,
        thresholdApplied: tax.threshold_applied
      });

      return {
        taxId: tax.tax_type_id,        // FIXED: was tax.tax_id (no such column)
        taxTypeId: tax.tax_type_id,
        taxCode: tax.tax_type_code,
        taxName: tax.tax_type_name,
        taxRate: parseFloat(tax.tax_rate),
        taxableAmount: parseFloat(tax.taxable_amount),
        taxAmount: parseFloat(tax.tax_amount),
        isExempt: tax.is_exempt,
        isZeroRated: tax.is_zero_rated,
        ledgerAccount: tax.ledger_account,

        // ✅ FIXED: Convert null to false
        isWithholding: tax.is_withholding || false,
        thresholdApplied: tax.threshold_applied || false,
        whtCertificateRequired: (tax.is_withholding && tax.threshold_applied) || false,

        calculationDetails: {
          countryCode: businessCountry,
          productCategory,
          transactionType,
          transactionDate: transactionDateForDB,
          amount: parseFloat(amount),
          customerType,
          isExempt,
          excludeWithholding,

          // ✅ ADDED BUSINESS LOGIC FIELDS:
          businessId: businessId,
          taxDecision: tax.is_withholding ?
            `WHT applied (${tax.tax_type_code})` :
            `Regular tax (${tax.tax_type_code})`,
          thresholdAmount: 1000000, // Default, should come from wht_thresholds table
          amountExceedsThreshold: parseFloat(amount) > 1000000, // ✅ FIXED: > not >=
          databaseFields: {
            is_withholding: tax.is_withholding,
            threshold_applied: tax.threshold_applied,
            tax_type_code: tax.tax_type_code,
            tax_type_name: tax.tax_type_name
          }
        }
      };

    } catch (error) {
      log.error('Tax calculation error:', {
        error: error.message,
        stack: error.stack,
        businessId,
        productCategory,
        amount
      });

      const code =
        (error.code && /^[A-Z_]+$/.test(error.code)) ? error.code
        : /TAX_RATE_GAP/.test(error.message) ? 'TAX_RATE_GAP'
        : 'TAX_CALCULATION_FAILED';

      const wrapped = new Error(`Tax calculation failed: ${error.message}`);
      wrapped.code = code;
      wrapped.status = 422;
      wrapped.cause = error;
      throw wrapped;
    } finally {
      if (ownsClient) client.release();
    }
  }

  /**
   * Parse any date input to date-only string (YYYY-MM-DD)
   * ✅ ASSETS SYSTEM PATTERN: Simple date extraction without timezone complications
   */
  static parseAsDateOnly(dateInput) {
    if (!dateInput) {
      // Use assets system pattern: get current date components directly
      const now = new Date();
      const year = now.getFullYear();
      const month = String(now.getMonth() + 1).padStart(2, '0');
      const day = String(now.getDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    }

    // If it's already a date-only string, return as-is
    if (typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateInput)) {
      return dateInput;
    }

    // If it's any other format, create Date object and extract components
    const date = new Date(dateInput);
    if (isNaN(date.getTime())) {
      // Invalid date, return current date
      const now = new Date();
      const year = now.getFullYear();
      const month = String(now.getMonth() + 1).padStart(2, '0');
      const day = String(now.getDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    }

    // ✅ ASSETS SYSTEM PATTERN: Extract date components directly
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  /**
   * Calculate tax for multiple line items (invoice)
   *
   * options.client             run every line on the caller's connection
   * options.excludeWithholding VAT only for every line (an item may override
   *                            with its own item.excludeWithholding)
   */
  static async calculateInvoiceTax(lineItems, businessId, countryCode, options = {}) {
    const calculations = [];
    let totalTaxableAmount = 0;
    let totalTaxAmount = 0;
    const taxBreakdown = {};
    let withholdingCount = 0;
    let thresholdAppliedCount = 0;

    log.info('Calculating invoice tax', {
      businessId,
      lineItemCount: lineItems.length,
      countryCode: countryCode || 'from business'
    });

    for (const [index, item] of lineItems.entries()) {
      try {
        const tax = await this.calculateItemTax({
          businessId,
          countryCode,  // Will get from business if not provided
          productCategory: item.productCategory,
          amount: item.amount,
          transactionType: item.transactionType || 'sale',
          customerType: item.customerType || 'company',
          isExempt: item.isExempt || false,
          transactionDate: item.transactionDate,
          excludeWithholding: item.excludeWithholding ?? options.excludeWithholding ?? false,
          client: options.client || null
        });

        calculations.push(tax);
        totalTaxableAmount += tax.taxableAmount;
        totalTaxAmount += tax.taxAmount;

        // Track withholding taxes
        if (tax.isWithholding) withholdingCount++;
        if (tax.thresholdApplied) thresholdAppliedCount++;

        // Group by tax code
        if (!taxBreakdown[tax.taxCode]) {
          taxBreakdown[tax.taxCode] = {
            taxCode: tax.taxCode,
            taxName: tax.taxName,
            taxRate: tax.taxRate,
            totalAmount: 0,
            isWithholding: tax.isWithholding,
            items: []
          };
        }

        taxBreakdown[tax.taxCode].totalAmount += tax.taxAmount;
        taxBreakdown[tax.taxCode].items.push({
          taxableAmount: tax.taxableAmount,
          taxAmount: tax.taxAmount,
          productCategory: item.productCategory,
          isWithholding: tax.isWithholding,
          thresholdApplied: tax.thresholdApplied
        });

      } catch (error) {
        log.error(`Failed to calculate tax for line item ${index + 1}:`, error);
        const wrapped = new Error(`Line item ${index + 1}: ${error.message}`);
        wrapped.code = error.code || 'TAX_CALCULATION_FAILED';
        wrapped.status = error.status || 422;
        wrapped.cause = error;
        throw wrapped;
      }
    }

    return {
      calculations,
      totals: {
        totalTaxableAmount,
        totalTaxAmount,
        withholdingCount,
        thresholdAppliedCount
      },
      taxBreakdown: Object.values(taxBreakdown),
      summary: {
        lineItemCount: lineItems.length,
        uniqueTaxTypes: Object.keys(taxBreakdown).length,
        withholdingItems: withholdingCount,
        timestamp: new Date().toISOString()
      }
    };
  }

  /**
   * Get available tax categories for a country
   */
  static async getTaxCategories(countryCode = 'UG') {
    const client = await getClient();

    try {
      // FIXED (v29.0): a JavaScript "//" comment used to sit inside this SQL
      // string, which PostgreSQL rejects (syntax error), so this method and
      // getTaxConfiguration() could never run. 'isWithholding' stays removed.
      const query = `
        SELECT
          pc.category_code,
          pc.category_name,
          pc.global_treatment,
          pc.description,
          pc.is_active,
          COALESCE(
            json_agg(
              json_build_object(
                'taxCode', tt.tax_code,
                'taxName', tt.tax_name,
                'priority', ctm.priority,
                'isActive', ctm.is_active
              )
            ) FILTER (WHERE tt.id IS NOT NULL),
            '[]'::json
          ) as tax_mappings
        FROM product_tax_categories pc
        LEFT JOIN country_product_tax_mappings ctm
          ON pc.category_code = ctm.product_category_code
          AND ctm.country_code = $1
        LEFT JOIN tax_types tt ON ctm.tax_type_id = tt.id
        WHERE pc.is_active = true
        GROUP BY pc.category_code, pc.category_name, pc.global_treatment, pc.description, pc.is_active
        ORDER BY pc.category_code;
      `;

      const result = await client.query(query, [countryCode]);
      return result.rows;

    } catch (error) {
      log.error('Error fetching tax categories:', error);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Get tax configuration for a country
   */
  static async getTaxConfiguration(countryCode = 'UG') {
    const client = await getClient();

    try {
      // Get tax rates
      const ratesQuery = await client.query(`
        SELECT
          tt.tax_code,
          tt.tax_name,
          tt.description,
          tt.tax_category,
          tt.is_recoverable,
          tt.is_withholding,
          ctr.tax_rate,
          ctr.effective_from,
          ctr.effective_to,
          ctr.is_default,
          ctr.notes
        FROM country_tax_rates ctr
        JOIN tax_types tt ON ctr.tax_type_id = tt.id
        WHERE ctr.country_code = $1
        ORDER BY tt.tax_code, ctr.effective_from
      `, [countryCode]);

      // Get withholding thresholds
      const thresholdsQuery = await client.query(`
        SELECT
          product_category_code,
          threshold_amount,
          effective_from,
          effective_to,
          is_active
        FROM wht_thresholds
        WHERE country_code = $1
        ORDER BY product_category_code, effective_from
      `, [countryCode]);

      // Get categories
      const categories = await this.getTaxCategories(countryCode);

      return {
        countryCode,
        taxRates: ratesQuery.rows,
        withholdingThresholds: thresholdsQuery.rows,
        taxCategories: categories,
        lastUpdated: new Date().toISOString()
      };

    } catch (error) {
      log.error('Error fetching tax configuration:', error);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Run test scenarios to verify tax system
   */
  static async runTestScenarios(businessId = 'ac7de9dd-7cc8-41c9-94f7-611a4ade5256') {
    const tests = [];

    try {
      // Test 1: VAT calculations
      const vatTests = [
        { date: '2024-06-15', expectedRate: 18.00, description: 'June 2024 (18% VAT)' },
        { date: '2024-08-15', expectedRate: 20.00, description: 'August 2024 (20% VAT)' }
      ];

      for (const test of vatTests) {
        try {
          const result = await this.calculateItemTax({
            businessId,
            productCategory: 'STANDARD_GOODS',
            amount: 1000000,
            transactionType: 'sale',
            transactionDate: test.date
          });

          tests.push({
            test: test.description,
            expected: test.expectedRate,
            actual: result.taxRate,
            isWithholding: result.isWithholding,
            passed: result.taxRate === test.expectedRate,
            error: null
          });
        } catch (error) {
          tests.push({
            test: test.description,
            expected: test.expectedRate,
            actual: null,
            passed: false,
            error: error.message
          });
        }
      }

      // Test 2: Exempt/Zero-rated
      const exemptTests = [
        { category: 'FINANCIAL_SERVICES', field: 'isExempt', expected: true, description: 'Financial Services (Exempt)' },
        { category: 'ESSENTIAL_GOODS', field: 'isZeroRated', expected: true, description: 'Essential Goods (Zero-rated)' }
      ];

      for (const test of exemptTests) {
        try {
          const result = await this.calculateItemTax({
            businessId,
            productCategory: test.category,
            amount: 500000,
            transactionType: 'sale'
          });

          tests.push({
            test: test.description,
            expected: test.expected,
            actual: result[test.field],
            passed: result[test.field] === test.expected,
            error: null
          });
        } catch (error) {
          tests.push({
            test: test.description,
            expected: test.expected,
            actual: null,
            passed: false,
            error: error.message
          });
        }
      }

      // Test 3: WHT calculation with threshold
      const whtTests = [
        { amount: 500000, expectedWHT: false, expectedThreshold: false, description: 'Services 500K (No WHT, below threshold)' },
        { amount: 1200000, expectedWHT: true, expectedThreshold: true, description: 'Services 1.2M (WHT applied, above threshold)' }
      ];

      for (const test of whtTests) {
        try {
          const result = await this.calculateItemTax({
            businessId,
            productCategory: 'SERVICES',
            amount: test.amount,
            customerType: 'company',
            transactionType: 'sale'
          });

          tests.push({
            test: test.description,
            expected: {
              isWithholding: test.expectedWHT,
              thresholdApplied: test.expectedThreshold
            },
            actual: {
              isWithholding: result.isWithholding,
              thresholdApplied: result.thresholdApplied,
              taxCode: result.taxCode,
              taxRate: result.taxRate
            },
            passed: result.isWithholding === test.expectedWHT &&
                   result.thresholdApplied === test.expectedThreshold,
            error: null
          });
        } catch (error) {
          tests.push({
            test: test.description,
            expected: test,
            actual: null,
            passed: false,
            error: error.message
          });
        }
      }

      return {
        tests,
        summary: {
          total: tests.length,
          passed: tests.filter(t => t.passed).length,
          failed: tests.filter(t => !t.passed && !t.error).length,
          errors: tests.filter(t => t.error).length
        },
        timestamp: new Date().toISOString(),
        businessId
      };

    } catch (error) {
      log.error('Tax test scenarios error:', error);
      throw error;
    }
  }

  /**
   * Get tax rate for specific category and country
   */
  static async getTaxRate(productCategory, countryCode = 'UG', date = new Date().toISOString().split('T')[0]) {
    const client = await getClient();

    try {
      // ✅ FIX: Ensure date-only string using assets system pattern
      const dateForDB = this.parseAsDateOnly(date);

      // Use a test business ID since function requires it
      const testBusinessId = 'ac7de9dd-7cc8-41c9-94f7-611a4ade5256';

      const query = `
        SELECT * FROM calculate_item_tax(
          $1, $2, $3, 100.00, 'sale', 'company', false, $4
        );
      `;

      const values = [
        testBusinessId,
        countryCode,
        productCategory,
        dateForDB  // ✅ FIXED: Use date-only string
      ];

      const result = await client.query(query, values);

      if (result.rows.length === 0) {
        throw new Error('No tax rate found');
      }

      const tax = result.rows[0];

      return {
        productCategory,
        countryCode,
        date: dateForDB,
        taxCode: tax.tax_type_code,
        taxName: tax.tax_type_name,
        taxRate: parseFloat(tax.tax_rate),
        isExempt: tax.is_exempt,
        isZeroRated: tax.is_zero_rated,
        isWithholding: tax.is_withholding || false  // ✅ FIXED: Convert null to false
      };

    } catch (error) {
      log.error('Error getting tax rate:', error);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Get all tax rules (from country_product_tax_mappings)
   */
  static async getTaxRules(countryCode = 'UG') {
    const client = await getClient();

    try {
      const query = `
        SELECT
          ctm.id,
          ctm.country_code,
          ctm.product_category_code,
          pc.category_name,
          pc.global_treatment,
          tt.tax_code,
          tt.tax_name,
          tt.is_withholding,
          ctm.conditions,
          ctm.priority,
          ctm.is_active,
          ctm.created_at,
          ctm.updated_at
        FROM country_product_tax_mappings ctm
        JOIN product_tax_categories pc ON ctm.product_category_code = pc.category_code
        JOIN tax_types tt ON ctm.tax_type_id = tt.id
        WHERE ctm.country_code = $1
        ORDER BY ctm.product_category_code, ctm.priority;
      `;

      const result = await client.query(query, [countryCode]);
      return result.rows;

    } catch (error) {
      log.error('Error fetching tax rules:', error);
      throw error;
    } finally {
      client.release();
    }
  }
}

export default TaxService;
