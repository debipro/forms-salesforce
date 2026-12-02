import type { H3Event } from "h3";
import {
  FlowRequestError,
  createDonationChain,
  createOffsiteOpportunity,
  discardOpportunity,
  firstDayOfNextMonth,
  getOffsiteOpportunity,
  hasActiveRecurringDonation,
  resolveContactByEmailOrDocument,
  setOpportunityStage,
  type AltaPersonal,
  type OffsiteOpportunity,
} from "~/server/utils/salesforce";
import { createMercadoPagoSession, getDebiSession } from "~/server/utils/debi";
import { orgPreset, type OrgConfig } from "~/server/org.config";
import type { DebiPaymentToken } from "~/composables/useDebiClient";

/**
 * Este flow es el de Cruz Roja Argentina: usa siempre su preset, sin
 * importar `SF_ORG_PRESET`.
 */
const ORG = orgPreset("cruz-roja");

/** Cómo registra la org una donación de Mercado Pago (`server/org.config.ts`). */
function mercadoPagoConfig(): NonNullable<OrgConfig["mercadoPago"]> {
  const config = ORG.mercadoPago;
  if (!config) {
    throw new FlowRequestError(
      "Mercado Pago no está habilitado para esta organización. Elegí tarjeta o CBU.",
      400,
    );
  }
  return config;
}

/**
 * Mayúscula inicial en cada palabra y el resto en minúscula, también después
 * de guion o apóstrofo: "maría JOSÉ  o'brien" → "María José O'Brien".
 */
function capitalizeName(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleLowerCase("es-AR")
    .replace(/(^|[\s'-])(\p{L})/gu, (_, separator: string, letter: string) =>
      separator + letter.toLocaleUpperCase("es-AR"),
    );
}

/**
 * Server endpoint for the "alta-donante-ong" flow.
 *
 * El Contact se busca por email **o** DNI, y el DNI recién se pide en el
 * paso 2, así que todo pasa en el submit final. Los campos propios de la org
 * salen del preset `cruz-roja` de `server/org.config.ts`.
 *
 *   `stage: "finalize"` — tarjeta o CBU.
 *     1. Busca el Contact: ninguno → lo crea; uno → lo actualiza; más de
 *        uno → rechaza (409).
 *     2. Mensual con una Recurring Donation activa → rechaza (409).
 *     3. Payment Method → Recurring Donation (mensual) u Opportunity (única).
 *
 *   `stage: "mercadopago"` — mismos pasos 1 y 2; después crea la Opportunity
 *     sin cobrar y una session de Debi solo con Mercado Pago. Devuelve la URL
 *     del checkout. La `success_url` lleva el id de la Opportunity y la
 *     frecuencia; Debi le agrega `session_id`.
 *
 *   `stage: "mercadopago-confirm"` — al volver de Mercado Pago. Verifica con
 *     Debi que la session esté aprobada, que sea de esta Opportunity y que el
 *     monto coincida, y la pasa a `Closed Won`.
 *
 *   `stage: "mercadopago-recurring"` — mensual pagada con Mercado Pago: con la
 *     tarjeta o CBU del donante crea la Recurring Donation desde el mes que
 *     viene, para no cobrarle dos veces el primero.
 */

type DonorFields = {
  personal: AltaPersonal;
  amount: number;
  frequency: string;
  dni: string;
  campaign?: string | null;
};

type FinalizeBody = DonorFields & {
  stage: "finalize";
  paymentMethodToken: DebiPaymentToken;
};

type MercadoPagoBody = DonorFields & { stage: "mercadopago" };

type MercadoPagoConfirmBody = {
  stage: "mercadopago-confirm";
  sessionId: string;
  opportunityId: string;
};

type MercadoPagoRecurringBody = {
  stage: "mercadopago-recurring";
  sessionId: string;
  opportunityId: string;
  paymentMethodToken: DebiPaymentToken;
};

type AltaBody =
  | FinalizeBody
  | MercadoPagoBody
  | MercadoPagoConfirmBody
  | MercadoPagoRecurringBody;

function invalidDonorFields(body: DonorFields): string | null {
  const p = body.personal;
  if (!p?.firstName || !p.lastName || !p.email) {
    return "Faltan datos personales obligatorios.";
  }
  if (!body.dni?.trim()) return "Falta el DNI del donante.";
  if (
    typeof body.amount !== "number" ||
    Number.isNaN(body.amount) ||
    body.amount <= 0
  ) {
    return "El monto tiene que ser un número positivo.";
  }
  return null;
}

function invalidToken(token: DebiPaymentToken | undefined): boolean {
  return !token?.id || !token?.type;
}

/** Resuelve el Contact y no deja duplicar la mensual. */
async function resolveDonor(body: DonorFields): Promise<string> {
  const p = body.personal;
  const { contactId } = await resolveContactByEmailOrDocument({
    personal: {
      ...p,
      firstName: capitalizeName(p.firstName),
      lastName: capitalizeName(p.lastName),
    },
    documentNumber: body.dni.trim(),
    extra: { LeadSource: "Web" },
    org: ORG,
  });

  if (
    body.frequency === "Mensual" &&
    (await hasActiveRecurringDonation(contactId))
  ) {
    throw new FlowRequestError(
      "Ya tenés una donación mensual activa con nosotros. Si querés cambiarla, escribinos.",
      409,
    );
  }
  return contactId;
}

/**
 * Solo confía en lo que devuelve Debi: la `success_url` la armó este servidor
 * con la clave secreta, así que el `opp` y `mensual` que trae son nuestros.
 */
async function verifyMercadoPagoReturn(
  sessionId: string,
  opportunityId: string,
): Promise<{ opportunity: OffsiteOpportunity; monthly: boolean }> {
  if (!sessionId || !opportunityId) {
    throw new FlowRequestError("Faltan los datos del pago.", 400);
  }
  const session = await getDebiSession(sessionId);
  const returnUrl = new URL(session.success_url);
  if (returnUrl.searchParams.get("opp") !== opportunityId) {
    throw new FlowRequestError("El pago no corresponde a esta donación.", 409);
  }
  if (session.resource?.status !== "approved") {
    throw new FlowRequestError(
      "Tu pago con Mercado Pago todavía no figura aprobado. Si se debitó, escribinos.",
      409,
    );
  }

  const opportunity = await getOffsiteOpportunity(opportunityId);
  if (!opportunity) {
    throw new FlowRequestError("No encontramos tu donación.", 404);
  }
  if (Number(opportunity.amount) !== Number(session.resource.amount)) {
    throw new FlowRequestError(
      "El monto pagado no coincide con la donación. Escribinos.",
      409,
    );
  }
  return { opportunity, monthly: returnUrl.searchParams.get("mensual") === "1" };
}

async function startMercadoPago(event: H3Event, body: MercadoPagoBody) {
  const mercadoPago = mercadoPagoConfig();
  const contactId = await resolveDonor(body);
  const monthly = body.frequency === "Mensual";
  const firstName = capitalizeName(body.personal.firstName);
  const lastName = capitalizeName(body.personal.lastName);

  const opportunityId = await createOffsiteOpportunity({
    contactId,
    amount: body.amount,
    name: `${firstName} ${lastName} - Donación Mercado Pago`,
    stageName: mercadoPago.pendingStage,
    fields: mercadoPago.fields,
    campaign: body.campaign ?? null,
  });

  const successUrl = new URL("/flow/alta-donante-ong", getRequestURL(event).origin);
  successUrl.searchParams.set("opp", opportunityId);
  if (monthly) successUrl.searchParams.set("mensual", "1");

  const orgName = useRuntimeConfig(event).public.orgName as string;
  try {
    const session = await createMercadoPagoSession({
      amount: body.amount,
      description: orgName ? `Donación a ${orgName}` : "Donación",
      successUrl: successUrl.toString(),
      customerName: `${firstName} ${lastName}`,
      customerEmail: body.personal.email,
      customerIdentificationNumber: body.dni.trim(),
    });
    return { checkoutUrl: session.public_uri };
  } catch (error) {
    await discardOpportunity(opportunityId);
    throw error;
  }
}

export default defineEventHandler(async (event) => {
  try {
    const body = await readBody<AltaBody>(event);

    if (body.stage === "finalize" || body.stage === "mercadopago") {
      const invalid = invalidDonorFields(body);
      if (invalid) {
        setResponseStatus(event, 400);
        return { error: true, message: invalid };
      }
    }

    if (body.stage === "finalize") {
      if (invalidToken(body.paymentMethodToken)) {
        setResponseStatus(event, 400);
        return { error: true, message: "El token de método de pago no es válido." };
      }
      const contactId = await resolveDonor(body);
      const result = await createDonationChain({
        contactId,
        amount: body.amount,
        frequency: body.frequency,
        paymentMethodToken: body.paymentMethodToken,
        campaign: body.campaign ?? null,
        documentNumber: body.dni.trim(),
        org: ORG,
      });
      return { error: false, data: result };
    }

    if (body.stage === "mercadopago") {
      return { error: false, data: await startMercadoPago(event, body) };
    }

    if (body.stage === "mercadopago-confirm") {
      const { opportunity, monthly } = await verifyMercadoPagoReturn(
        body.sessionId,
        body.opportunityId,
      );
      const { paidStage } = mercadoPagoConfig();
      if (opportunity.stageName !== paidStage) {
        await setOpportunityStage(opportunity.id, paidStage);
      }
      const needsRecurring =
        monthly &&
        !!opportunity.contactId &&
        !(await hasActiveRecurringDonation(opportunity.contactId));
      return { error: false, data: { monthly, needsRecurring } };
    }

    if (body.stage === "mercadopago-recurring") {
      if (invalidToken(body.paymentMethodToken)) {
        setResponseStatus(event, 400);
        return { error: true, message: "El token de método de pago no es válido." };
      }
      const { opportunity, monthly } = await verifyMercadoPagoReturn(
        body.sessionId,
        body.opportunityId,
      );
      if (!monthly || !opportunity.contactId || !opportunity.amount) {
        setResponseStatus(event, 400);
        return { error: true, message: "Esta donación no es mensual." };
      }
      if (await hasActiveRecurringDonation(opportunity.contactId)) {
        setResponseStatus(event, 409);
        return {
          error: true,
          message: "Ya tenés una donación mensual activa con nosotros.",
        };
      }
      const result = await createDonationChain({
        contactId: opportunity.contactId,
        amount: opportunity.amount,
        frequency: "Mensual",
        paymentMethodToken: body.paymentMethodToken,
        recurringStartDate: firstDayOfNextMonth(),
        org: ORG,
      });
      return { error: false, data: result };
    }

    setResponseStatus(event, 400);
    return { error: true, message: "Stage desconocido." };
  } catch (error) {
    if (error instanceof FlowRequestError) {
      setResponseStatus(event, error.status);
      return { error: true, message: error.message };
    }
    const message =
      error instanceof Error
        ? error.message
        : "Error desconocido al procesar el alta.";
    setResponseStatus(event, 422);
    return { error: true, message };
  }
});
