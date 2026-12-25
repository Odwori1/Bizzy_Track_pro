// File: backend/app/services/vendorPaymentService.js
import { getClient } from '../utils/database.js';
import { log } from '../utils/logger.js';
import { PurchaseOrderService } from './purchaseOrderService.js';
import { v4 as uuidv4 } from 'uuid';

/**
 * VENDOR PAYMENT SERVICE
 * Handles supplier payments and payment batches
 */
export class VendorPaymentService {
  
  /**
   * Create a new vendor payment. Same rules and accounting as paying the purchase order.
   */
  static async createPayment(paymentData, businessId, userId, sharedClient = null) {
    const result = await PurchaseOrderService.payPurchaseOrder(
      businessId, paymentData.purchase_order_id, paymentData, userId, sharedClient);
    return result.vendor_payment;
  }

  /**
   * Get payment by ID
   */
  static async getPaymentById(paymentId, businessId) {
    try {
      const result = await getClient().then(client =>
        client.query(
          `SELECT vp.*, 
                  po.po_number, po.total_amount as po_total,
                  s.name as supplier_name, s.tax_id as supplier_tin
           FROM vendor_payments vp
           JOIN purchase_orders po ON po.id = vp.purchase_order_id
           JOIN suppliers s ON s.id = vp.supplier_id
           WHERE vp.id = $1 AND vp.business_id = $2`,
          [paymentId, businessId]
        ).then(res => {
          client.release();
          return res;
        })
      );
      
      return result.rows[0] || null;
      
    } catch (error) {
      log.error('Error getting vendor payment:', error);
      throw error;
    }
  }
  
  /**
   * List payments for a business
   */
  static async listPayments(businessId, filters = {}) {
    try {
      let query = `
        SELECT vp.*, 
               po.po_number,
               s.name as supplier_name
        FROM vendor_payments vp
        JOIN purchase_orders po ON po.id = vp.purchase_order_id
        JOIN suppliers s ON s.id = vp.supplier_id
        WHERE vp.business_id = $1
      `;
      
      const params = [businessId];
      let paramIndex = 2;
      
      if (filters.supplier_id) {
        query += ` AND vp.supplier_id = $${paramIndex}`;
        params.push(filters.supplier_id);
        paramIndex++;
      }
      
      if (filters.purchase_order_id) {
        query += ` AND vp.purchase_order_id = $${paramIndex}`;
        params.push(filters.purchase_order_id);
        paramIndex++;
      }
      
      if (filters.payment_method) {
        query += ` AND vp.payment_method = $${paramIndex}`;
        params.push(filters.payment_method);
        paramIndex++;
      }
      
      if (filters.reconciliation_status) {
        query += ` AND vp.reconciliation_status = $${paramIndex}`;
        params.push(filters.reconciliation_status);
        paramIndex++;
      }
      
      if (filters.start_date) {
        query += ` AND vp.payment_date >= $${paramIndex}`;
        params.push(filters.start_date);
        paramIndex++;
      }
      
      if (filters.end_date) {
        query += ` AND vp.payment_date <= $${paramIndex}`;
        params.push(filters.end_date);
        paramIndex++;
      }
      
      query += ` ORDER BY vp.payment_date DESC, vp.created_at DESC`;
      
      if (filters.limit) {
        query += ` LIMIT $${paramIndex}`;
        params.push(filters.limit);
      }
      
      const result = await getClient().then(client =>
        client.query(query, params).then(res => {
          client.release();
          return res;
        })
      );
      
      return result.rows;
      
    } catch (error) {
      log.error('Error listing vendor payments:', error);
      throw error;
    }
  }
  
  /**
   * Update payment reconciliation status
   */
  static async updateReconciliationStatus(paymentId, businessId, status, userId) {
    try {
      const result = await getClient().then(client =>
        client.query(
          `UPDATE vendor_payments 
           SET reconciliation_status = $1,
               reconciled_at = NOW(),
               reconciled_by = $2,
               updated_at = NOW()
           WHERE id = $3 AND business_id = $4
           RETURNING *`,
          [status, userId, paymentId, businessId]
        ).then(res => {
          client.release();
          return res;
        })
      );
      
      return result.rows[0];
      
    } catch (error) {
      log.error('Error updating payment reconciliation:', error);
      throw error;
    }
  }
  
  /**
   * Get payment summary statistics
   */
  static async getPaymentSummary(businessId, period = 'month') {
    try {
      let dateFilter = '';
      
      if (period === 'month') {
        dateFilter = "AND payment_date >= date_trunc('month', CURRENT_DATE)";
      } else if (period === 'quarter') {
        dateFilter = "AND payment_date >= date_trunc('quarter', CURRENT_DATE)";
      } else if (period === 'year') {
        dateFilter = "AND payment_date >= date_trunc('year', CURRENT_DATE)";
      }
      
      const result = await getClient().then(client =>
        client.query(
          `SELECT 
            COUNT(*) as total_payments,
            COALESCE(SUM(amount), 0) as total_amount,
            COUNT(DISTINCT supplier_id) as unique_suppliers,
            COUNT(DISTINCT purchase_order_id) as unique_pos,
            COUNT(CASE WHEN payment_method = 'bank' THEN 1 END) as bank_payments,
            COUNT(CASE WHEN payment_method = 'cash' THEN 1 END) as cash_payments,
            COUNT(CASE WHEN payment_method = 'mobile_money' THEN 1 END) as mobile_payments,
            COUNT(CASE WHEN reconciliation_status = 'pending' THEN 1 END) as pending_reconciliation,
            COUNT(CASE WHEN reconciliation_status = 'reconciled' THEN 1 END) as reconciled_count
           FROM vendor_payments
           WHERE business_id = $1 ${dateFilter}`,
          [businessId]
        ).then(res => {
          client.release();
          return res;
        })
      );
      
      return result.rows[0];
      
    } catch (error) {
      log.error('Error getting payment summary:', error);
      throw error;
    }
  }
}

export default VendorPaymentService;
