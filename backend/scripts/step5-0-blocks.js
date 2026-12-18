/*<<<REGION1>>>*/
rules = Number((await client.query(
        `SELECT (SELECT count(*) FROM volume_discount_tiers WHERE business_id = $1 AND is_active = true)
              + (SELECT count(*) FROM promotional_discounts WHERE business_id = $1 AND is_active = true AND valid_to > now()) AS n`,
        [businessId])).rows[0].n);
/*<<<REGION2>>>*/
    // STEP5-0-APPLIED
    // 5. a valid promo code applies a discount and the totals still add up (D2, valid)
    await savepoint(async () => {
      try {
        const inv = await create([man({ quantity: 2, unit_price: 5000 })], { promo_code: 'STEP5-PROMO10' });
        const r = await row(inv.id);
        report(Number(r.discount) > 0, 'valid promo STEP5-PROMO10 applies a discount', `discount ${r.discount}`);
        const expected = (Number(r.subtotal) + Number(r.tax) - Number(r.discount)).toFixed(2);
        report(r.total === expected, 'promo total = subtotal + tax - discount', r.total);
      } catch (e) {
        report(false, 'valid promo STEP5-PROMO10 applies a discount', `${e.code || ''} ${e.message}`);
      }
    });

    // 6. a 30 percent promo: report how the approval path behaves (information only, never fails)
    await savepoint(async () => {
      try {
        const inv = await create([man({ quantity: 2, unit_price: 5000 })], { promo_code: 'STEP5-BIG30' });
        const r = await row(inv.id);
        info(`STEP5-BIG30: requires_approval=${inv.requires_approval} approval_id=${inv.approval_id} discount=${r.discount} total=${r.total}`);
        const ap = await client.query(
          `SELECT status, original_amount::text AS original_amount, requested_discount::text AS requested_discount,
                  calculated_discount::text AS calculated_discount, discount_percentage::text AS pct,
                  discount_type, transaction_type, invoice_id IS NOT NULL AS linked_to_invoice
             FROM discount_approvals WHERE invoice_id = $1 OR id = $2::uuid`,
          [inv.id, inv.approval_id || null]);
        info(`approval rows: ${JSON.stringify(ap.rows)}`);
      } catch (e) {
        info(`STEP5-BIG30 refused or probe failed: ${e.code || ''} ${e.message}`);
      }
    });
/*<<<END>>>*/
