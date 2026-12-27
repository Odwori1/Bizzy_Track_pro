# BizzyTrack Pro: handover notes

Code: https://github.com/Odwori1/Bizzy_Track_pro (GitHub user: Odwori1). Ask the owner for access.
Base report: Invoice Accounting Handover Report v31.0. These notes list what changed after it.

## Done since v31.0
- P1: atomic PO payment, one payment path, per-business numbers (migration 1533)
- P2: partial PO receiving, weighted average cost, cancel with reversal (migration 1534)
- 5f and 5d: discount approval reaches the invoice; issue and cancel routes
- S1: invoices move stock and record cost of sales

## Method
backend/scripts holds a blocks file, an apply script (run with --dry first) and a check per step.
Service checks roll back. check-po-gate.mjs and check-invoice-gate.mjs call the running API
and keep their rows: use a test business only. Restart the API after applying a step.

## Still open
Purchase VAT, supplier and customer refunds, VAT return, dashboards, tax posting repair,
database guards, reconciliation script, screens review, proof on a second business.
- U1: invoice payment form (methods, wallet choice), payment history on the invoice screen
