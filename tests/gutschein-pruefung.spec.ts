import type Stripe from "stripe";
import { expect, test } from "playwright/test";
import { isTestKeyInProduction, voucherRejection } from "@/lib/voucher-order";

/*
  Wann aus einer Stripe-Session ein Gutschein werden darf.

  Anlass: Auf der Website lag ein Stripe-TESTschlüssel. Echte Karten wurden
  abgelehnt – und mit der öffentlich bekannten Testkarte hätte jeder einen
  echt aussehenden Gutschein bekommen, ohne zu bezahlen.
*/

function session(changes: Record<string, unknown> = {}) {
  return {
    id: "cs_live_abc",
    livemode: true,
    mode: "payment",
    payment_status: "paid",
    currency: "eur",
    amount_total: 18_000,
    metadata: {
      voucherId: "wert-custom",
      voucherAmount: "20000",
      paymentAmount: "18000",
    },
    payment_intent: {
      metadata: {},
      latest_charge: { refunded: false, disputed: false },
    },
    ...changes,
  } as unknown as Stripe.Checkout.Session;
}

test.describe("gutschein prüfung", () => {
  const before = { ...process.env };

  test.beforeEach(() => {
    process.env.VERCEL_ENV = "production";
  });

  test.afterEach(() => {
    process.env = { ...before };
  });

  test("a genuine paid purchase is accepted", () => {
    expect(voucherRejection(session())).toBeNull();
  });

  const cases: [string, Record<string, unknown>][] = [
    ["test payment", { livemode: false }],
    ["unpaid session", { payment_status: "unpaid" }],
    ["zero payment", { payment_status: "no_payment_required" }],
    ["subscription", { mode: "subscription" }],
    ["other product on the same account", { metadata: {} }],
    ["amount differs", { amount_total: 100 }],
    ["other currency", { currency: "huf" }],
    ["refunded", { payment_intent: { latest_charge: { refunded: true } } }],
    ["disputed", { payment_intent: { latest_charge: { disputed: true } } }],
  ];

  for (const [name, changes] of cases) {
    test(`no voucher: ${name}`, () => {
      expect(voucherRejection(session(changes))).not.toBeNull();
    });
  }

  test("test payments only work outside production", () => {
    process.env.VERCEL_ENV = "preview";
    expect(voucherRejection(session({ livemode: false }))).toBeNull();
  });

  test("a test key on the public website is recognised", () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_x";
    expect(isTestKeyInProduction()).toBe(true);
    process.env.STRIPE_SECRET_KEY = "sk_live_x";
    expect(isTestKeyInProduction()).toBe(false);
  });
});
