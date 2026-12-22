import { clean } from "@/lib/email";
import { calculateVoucherDiscount, getVoucherDiscountPromotion } from "@/lib/promotions";
import { siteUrl } from "@/lib/site";
import {
  getStripe,
  isTestKeyInProduction,
  VOUCHER_ID,
} from "@/lib/voucher-order";
import { formatEuro } from "@/lib/vouchers";
import { getActivePromotions } from "@/sanity/queries";

type CheckoutPayload = {
  voucherCustomAmount?: string;
  voucherAmount?: number;
  paymentAmount?: number;
  discountAmount?: number;
  discountPercent?: number;
  promotionId?: string;
  name?: string;
  email?: string;
  phone?: string;
  recipient?: string;
  message?: string;
  street?: string;
  zip?: string;
  city?: string;
  /** "email" (Standard) oder "post". */
  delivery?: string;
  /** Bestätigung von AGB und Widerrufsbelehrung. */
  acceptedTerms?: boolean;
};

const MIN_CENTS = 5_000;
/** Obergrenze gegen Tippfehler und Missbrauch mit gestohlenen Karten. */
const MAX_CENTS = 500_000;

const UNAVAILABLE =
  "Der Online-Kauf ist gerade nicht möglich. Es wurde nichts abgebucht. " +
  "Bitte melde dich kurz über die Kontaktseite, dann bekommst du deinen Gutschein direkt von Regina.";

function metadataValue(value: string) {
  return value.slice(0, 500);
}

export async function POST(req: Request) {
  try {
    const body = (await req.json()) as CheckoutPayload;
    const voucherCustomAmount = clean(body.voucherCustomAmount, 20);
    const name = clean(body.name, 120);
    const email = clean(body.email, 180);
    const phone = clean(body.phone, 40);
    const recipient = clean(body.recipient, 160);
    const message = clean(body.message, 500);
    const street = clean(body.street, 160);
    const zip = clean(body.zip, 16);
    const city = clean(body.city, 80);
    // Digitaler Versand ist der Standard. Post nur, wenn ausdrücklich gewählt.
    const delivery = body.delivery === "post" ? "post" : "email";

    // Nur schlichte Beträge. Number() allein nähme auch "1e5" oder "0x100" an.
    const amount = /^\d{1,6}([.,]\d{0,2})?$/.test(voucherCustomAmount)
      ? Number(voucherCustomAmount.replace(",", "."))
      : NaN;
    const voucherAmount = Math.round(amount * 100);

    if (!voucherCustomAmount || Number.isNaN(amount) || voucherAmount < MIN_CENTS) {
      return Response.json(
        { error: "Bitte gib einen Gutscheinbetrag ab 50 € ein." },
        { status: 400 }
      );
    }

    if (voucherAmount > MAX_CENTS) {
      return Response.json(
        {
          error: `Online sind Gutscheine bis ${formatEuro(MAX_CENTS)} möglich. Für höhere Beträge melde dich bitte direkt.`,
        },
        { status: 400 }
      );
    }

    if (!name || !email || !recipient) {
      return Response.json(
        {
          error:
            "Name, E-Mail und Gutscheinempfänger sind für den Kauf erforderlich.",
        },
        { status: 400 }
      );
    }

    // Die Anschrift wird NUR beim Postversand gebraucht. Sie vorher als
    // Pflichtfeld zu verlangen, war der teuerste Abbruchgrund im Checkout:
    // Wer ein Geschenk kurzfristig sucht, will es sofort ausdrucken.
    if (delivery === "post" && (!street || !zip || !city)) {
      return Response.json(
        {
          error:
            "Für den Postversand werden Straße, PLZ und Ort benötigt.",
        },
        { status: 400 }
      );
    }

    if (!body.acceptedTerms) {
      return Response.json(
        {
          error:
            "Bitte bestätige AGB und Widerrufsbelehrung, um fortzufahren.",
        },
        { status: 400 }
      );
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return Response.json(
        { error: "Bitte gib eine gültige E-Mail-Adresse ein." },
        { status: 400 }
      );
    }

    if (phone && !/^[+\d\s()/.-]{5,40}$/.test(phone)) {
      return Response.json(
        { error: "Bitte gib eine gültige Telefonnummer ein." },
        { status: 400 }
      );
    }

    const stripe = getStripe();

    // Ein Testschlüssel auf der öffentlichen Website heißt: Echte Karten werden
    // abgelehnt, erfundene angenommen. Dann lieber gar nicht verkaufen.
    if (!stripe || isTestKeyInProduction()) {
      console.error(
        "[checkout] KEIN VERKAUF MÖGLICH: STRIPE_SECRET_KEY fehlt oder ist kein Live-Schlüssel (sk_live_…)."
      );
      return Response.json({ error: UNAVAILABLE }, { status: 503 });
    }

    /*
      Bewusst die zentrale siteUrl statt NEXT_PUBLIC_SITE_URL direkt:

      1. Die Variable war eine harte Voraussetzung – fehlte sie, brach der
         Checkout mit HTTP 500 ab, obwohl ein sinnvoller Wert bekannt ist.
      2. siteUrl filtert localhost und vercel.app heraus. Stand in der Variable
         "http://localhost:3000", landete ein zahlender Kunde nach Stripe auf
         seinem eigenen Rechner.
    */
    const checkoutBaseUrl = siteUrl.replace(/\/$/, "");

    const voucherName = "Wertgutschein R.ArtPhotographie";
    const address = [street, zip, city].filter(Boolean).join(", ");
    const activePromotions = await getActivePromotions();
    const voucherPromotion = getVoucherDiscountPromotion(activePromotions);
    const pricing = calculateVoucherDiscount(voucherAmount, voucherPromotion);
    const paymentAmount = pricing.paymentAmount;
    const discountLabel =
      voucherPromotion && pricing.discountAmount > 0
        ? voucherPromotion.badge || voucherPromotion.title
        : "";

    if (paymentAmount < 50) {
      return Response.json(
        { error: "Der rabattierte Zahlbetrag ist für Stripe zu niedrig." },
        { status: 400 }
      );
    }

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      customer_email: email,
      success_url: `${checkoutBaseUrl}/gutscheine/erfolg?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${checkoutBaseUrl}/gutscheine?zahlung=abgebrochen`,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "eur",
            unit_amount: paymentAmount,
            product_data: {
              name: voucherName,
              description:
                delivery === "post"
                  ? `Wertgutschein über ${formatEuro(voucherAmount)}, als PDF und per Post`
                  : `Wertgutschein über ${formatEuro(voucherAmount)}, sofort als PDF`,
            },
          },
        },
      ],
      metadata: {
        voucherId: VOUCHER_ID,
        voucherName,
        amount: String(paymentAmount),
        voucherAmount: String(voucherAmount),
        paymentAmount: String(paymentAmount),
        discountAmount: String(pricing.discountAmount),
        discountPercent: String(pricing.percent),
        promotionId: metadataValue(voucherPromotion?.id || ""),
        promotionTitle: metadataValue(discountLabel),
        promoCode: metadataValue(voucherPromotion?.promoCode || ""),
        customerName: metadataValue(name),
        customerEmail: metadataValue(email),
        customerPhone: metadataValue(phone),
        recipient: metadataValue(recipient),
        message: metadataValue(message),
        street: metadataValue(street),
        zip: metadataValue(zip),
        city: metadataValue(city),
        address: metadataValue(address),
        delivery,
      },
      payment_intent_data: {
        metadata: {
          voucherId: VOUCHER_ID,
          voucherName,
          amount: String(paymentAmount),
          voucherAmount: String(voucherAmount),
          paymentAmount: String(paymentAmount),
          discountAmount: String(pricing.discountAmount),
          discountPercent: String(pricing.percent),
          promotionId: metadataValue(voucherPromotion?.id || ""),
          promotionTitle: metadataValue(discountLabel),
          promoCode: metadataValue(voucherPromotion?.promoCode || ""),
          customerName: metadataValue(name),
          customerEmail: metadataValue(email),
          customerPhone: metadataValue(phone),
          recipient: metadataValue(recipient),
          message: metadataValue(message),
          street: metadataValue(street),
          zip: metadataValue(zip),
          city: metadataValue(city),
          address: metadataValue(address),
          delivery,
        },
      },
    });

    if (!session.url) {
      return Response.json(
        { error: "Checkout konnte nicht gestartet werden." },
        { status: 500 }
      );
    }

    return Response.json({ url: session.url });
  } catch (error) {
    console.error("[checkout] Checkout fehlgeschlagen:", error);
    return Response.json(
      { error: "Checkout konnte nicht gestartet werden." },
      { status: 500 }
    );
  }
}
