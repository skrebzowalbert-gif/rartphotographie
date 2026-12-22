import Stripe from "stripe";
import {
  orderNumberFor,
  validUntilFor,
  voucherCodeFor,
} from "@/lib/voucher-code";

export type DeliveryMode = "email" | "post";

export type VoucherOrder = {
  sessionId: string;
  orderNumber: string;
  code: string;
  /** Wert des Gutscheins (nicht der ggf. rabattierte Zahlbetrag). */
  voucherAmount: number;
  paidAmount: number;
  discountAmount: number;
  discountPercent: number;
  promotionTitle: string;
  buyerName: string;
  buyerEmail: string;
  buyerPhone: string;
  recipient: string;
  message: string;
  delivery: DeliveryMode;
  address: { street: string; zip: string; city: string };
  validUntil: Date;
  createdAt: Date;
};

/** Kennung in den Metadaten, an der ein Gutscheinkauf dieser Website erkennbar ist. */
export const VOUCHER_ID = "wert-custom";

export function getStripe() {
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key) return null;
  return new Stripe(key);
}

/**
 * Dürfen Testzahlungen als Zahlung gelten?
 *
 * Auf der öffentlichen Website NIE. Im Stripe-Testmodus "bezahlt" jeder mit der
 * öffentlich dokumentierten Karte 4242 4242 4242 4242, ohne dass Geld fließt –
 * Stripe meldet die Session trotzdem als "paid". Nur Vorschau-Deployments und
 * lokale Entwicklung dürfen damit arbeiten.
 */
export function testPaymentsAllowed() {
  return process.env.VERCEL_ENV !== "production";
}

/** Ist auf der öffentlichen Website versehentlich ein Testschlüssel hinterlegt? */
export function isTestKeyInProduction() {
  const key = process.env.STRIPE_SECRET_KEY?.trim() || "";
  return !testPaymentsAllowed() && !/^(sk|rk)_live_/.test(key);
}

/**
 * Warum aus dieser Session KEIN Gutschein werden darf – oder null, wenn alles
 * stimmt. Einzige Prüfstelle für Webhook, PDF-Route und Erfolgsseite.
 */
export function voucherRejection(
  session: Stripe.Checkout.Session
): string | null {
  const meta = session.metadata || {};

  if (!session.livemode && !testPaymentsAllowed()) return "Testzahlung";
  if (session.mode !== "payment") return "keine Einmalzahlung";
  if (session.payment_status !== "paid") return "nicht bezahlt";
  // Andere Verkäufe über dasselbe Stripe-Konto sind keine Gutscheine.
  if (meta.voucherId !== VOUCHER_ID) return "kein Gutscheinkauf";

  const voucherAmount = Number(meta.voucherAmount);
  if (!Number.isInteger(voucherAmount) || voucherAmount <= 0) {
    return "Gutscheinwert fehlt";
  }
  if (
    session.currency !== "eur" ||
    session.amount_total === null ||
    session.amount_total !== Number(meta.paymentAmount)
  ) {
    return "gezahlter Betrag weicht ab";
  }

  // Nach Erstattung oder Rückbuchung bleibt payment_status auf "paid" stehen.
  // Ohne diesen Blick auf die Buchung ließe sich der Gutschein behalten,
  // obwohl das Geld zurückgegangen ist.
  const intent = expandedIntent(session);
  const charge = intent?.latest_charge;
  if (charge && typeof charge !== "string") {
    if (charge.refunded) return "erstattet";
    if (charge.disputed) return "Zahlung angefochten";
  }

  return null;
}

function expandedIntent(session: Stripe.Checkout.Session) {
  return session.payment_intent && typeof session.payment_intent !== "string"
    ? session.payment_intent
    : null;
}

/** Lädt eine Session samt Buchung. Wirft, wenn Stripe nicht antwortet. */
export function retrieveVoucherSession(stripe: Stripe, sessionId: string) {
  return stripe.checkout.sessions.retrieve(sessionId, {
    expand: ["payment_intent.latest_charge"],
  });
}

/**
 * Leitet alle Bestelldaten aus einer Stripe-Session ab.
 *
 * Einzige Quelle der Wahrheit für Webhook, PDF-Route und Erfolgsseite. Vorher
 * baute jede Stelle ihre eigenen Werte aus den Metadaten zusammen – dadurch
 * konnten Bestellnummer und Betrag zwischen E-Mail und Seite abweichen.
 */
export function toVoucherOrder(session: Stripe.Checkout.Session): VoucherOrder {
  const meta = session.metadata || {};
  // Beim Ausstellen gespeicherte Werte haben Vorrang: Sie bleiben gleich, auch
  // wenn der Webhook-Schlüssel einmal getauscht wird.
  const issued = expandedIntent(session)?.metadata || {};
  // Ein Testgutschein muss auf den ersten Blick als solcher erkennbar sein.
  const codePrefix = session.livemode ? "" : "TEST-";
  const paidAmount =
    session.amount_total ?? Number(meta.paymentAmount || meta.amount || 0);

  return {
    sessionId: session.id,
    orderNumber:
      issued.orderNumber || orderNumberFor(session.id, session.created),
    code: issued.voucherCode || `${codePrefix}${voucherCodeFor(session.id)}`,
    voucherAmount: Number(meta.voucherAmount || paidAmount),
    paidAmount,
    discountAmount: Number(meta.discountAmount || 0),
    discountPercent: Number(meta.discountPercent || 0),
    promotionTitle: meta.promotionTitle || "",
    buyerName:
      meta.customerName || session.customer_details?.name || "Nicht angegeben",
    buyerEmail:
      session.customer_details?.email ||
      session.customer_email ||
      meta.customerEmail ||
      "",
    buyerPhone: meta.customerPhone || "",
    recipient: meta.recipient || "",
    message: meta.message || "",
    delivery: meta.delivery === "post" ? "post" : "email",
    address: {
      street: meta.street || "",
      zip: meta.zip || "",
      city: meta.city || "",
    },
    validUntil: validUntilFor(session.created),
    createdAt: new Date((session.created || 0) * 1000),
  };
}

/** Lädt eine Session und gibt sie nur zurück, wenn ihr ein Gutschein zusteht. */
export async function loadPaidSession(sessionId: string | undefined) {
  if (!sessionId || !sessionId.startsWith("cs_")) return null;

  const stripe = getStripe();
  if (!stripe) return null;

  try {
    const session = await retrieveVoucherSession(stripe, sessionId);
    const rejection = voucherRejection(session);

    if (rejection) {
      console.warn("[gutschein] abgelehnt:", rejection, session.id);
      return null;
    }

    return session;
  } catch (error) {
    console.error("[gutschein] Session konnte nicht geladen werden:", error);
    return null;
  }
}
