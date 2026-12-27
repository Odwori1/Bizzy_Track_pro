# What the frontend must follow. The backend decides; change screens to match it.
- Invoices: issue (POST /api/invoices/:id/issue) and cancel (/:id/cancel). "paid" cannot be set.
- Invoice statuses: draft, sent, partially_paid, paid, cancelled.
- Invoice payment: payment_method cash, bank_transfer, credit_card, mobile_money, cheque, other;
  send wallet_id when more than one wallet fits, and an idempotency_key.
- Product lines take stock at issue and can be refused with INSUFFICIENT_STOCK.
- Purchase orders: partially_received status; receive takes items or nothing (all); cancel route;
  pay with cash, bank or mobile_money only (not accounts_payable).
- Errors carry success:false, a code, and a message in "error" or "message".
