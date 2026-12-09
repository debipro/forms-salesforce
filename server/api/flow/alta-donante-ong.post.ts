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
  type AltaOrgSchema,
  type AltaPersonal,
  type OffsiteOpportunity,
} from "~/server/utils/salesforce";
import {
  chargeCardInBinaryMode,
  createMercadoPagoSession,
  getDebiSession,
} from "~/server/utils/debi";
import type { DebiPaymentToken } from "~/composables/useDebiClient";

/**
 * Campos de la org de Cruz Roja Argentina, tomados de su Flow
 * "[TC-Form] Crear Contacto y/o Donación PACKAGE". En esa org el cobro de
 * TuCuota lo dispara `Plataforma_de_pago__c` (obligatorio en la Recurring
 * Donation), y no existen `CUIT__c` ni `Crear_oportunidad_mes_en_curso__c`.
 */
const CRUZ_ROJA_SCHEMA: AltaOrgSchema = {
  preferredEmailValue: "Personal",
  contactDocumentField: "DNI__c",
  contactCuitField: null,
  opportunityDocumentField: null,
  opportunity: {
    stageName: "Pledged",
    recordTypeDeveloperName: null,
    fields: { Plataforma_de_pago__c: "TuCuota" },
  },
  recurring: {
    fields: {
      Plataforma_de_pago__c: "TuCuota",
      npsp__Day_of_Month__c: "1",
      npsp__RecurringType__c: "Open",
      npsp__Status__c: "Active",
    },
    currentMonthOppField: null,
  },
};

/**
 * Así registra la org sus donaciones de Mercado Pago: `Pledged` hasta que se
 * cobra, `Closed Won` después. Con esta plataforma el Flow de TuCuota no
 * genera ningún cobro.
 */
const MERCADOPAGO_OPPORTUNITY = {
  fields: { Plataforma_de_pago__c: "Mercadopago" },
  pendingStage: "Pledged",
  paidStage: "Closed Won",
};

/**
 * Tarjeta cobrada al instante por la API de Debi (`binary_mode`). Como el
 * cobro ya pasó, la Opportunity no lleva `Plataforma_de_pago__c = TuCuota`:
 * si la llevara, el Flow de TuCuota la cobraría de nuevo. Si el cobro se
 * rechaza queda `Closed Lost`, como registro del intento.
 */
const IMMEDIATE_CARD_OPPORTUNITY = {
  fields: {} as Record<string, string>,
  pendingStage: "Pledged",
  paidStage: "Closed Won",
  lostStage: "Closed Lost",
};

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
 * El Contact se busca por email **o** DNI, igual que el Flow de la org, y el
 * DNI recién se pide en el paso 2, así que todo pasa en el submit final.
 *
 *   `stage: "finalize"` — tarjeta o CBU.
 *     1. Busca el Contact: ninguno → lo crea; uno → lo actualiza; más de
 *        uno → rechaza (409).
 *     2. Mensual con una Recurring Donation activa → rechaza (409).
 *     3. Tarjeta: intenta cobrarla al instante con `binary_mode` (ver
 *        `chargeCardNow`). Si Debi no puede, o es CBU, sigue el paso 4.
 *     4. Payment Method → Recurring Donation (mensual) u Opportunity (única),
 *        que TuCuota cobra de forma asincrónica.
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

/** Pasos 1 y 2 del Flow de la org: resolver el Contact y no duplicar la mensual. */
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
    schema: CRUZ_ROJA_SCHEMA,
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
  const contactId = await resolveDonor(body);
  const monthly = body.frequency === "Mensual";
  const firstName = capitalizeName(body.personal.firstName);
  const lastName = capitalizeName(body.personal.lastName);

  const opportunityId = await createOffsiteOpportunity({
    contactId,
    amount: body.amount,
    name: `${firstName} ${lastName} - Donación Mercado Pago`,
    stageName: MERCADOPAGO_OPPORTUNITY.pendingStage,
    fields: MERCADOPAGO_OPPORTUNITY.fields,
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

/**
 * Intenta cobrar la tarjeta al instante con `binary_mode`. Devuelve `null`
 * cuando Debi no tiene un gateway que pueda hacerlo: no se creó ningún pago,
 * así que el alta sigue por el canal de siempre (TuCuota cobra la
 * Opportunity de forma asincrónica).
 *
 *   - Aprobado: la Opportunity queda `Closed Won` y, si es mensual, la
 *     Recurring Donation arranca el mes que viene (como con Mercado Pago).
 *   - Rechazado: la Opportunity queda `Closed Lost` y se muestra el error.
 *   - Otro estado: la Opportunity queda `Pledged` sin TuCuota, para no
 *     cobrar dos veces; hay que revisarla a mano.
 */
async function chargeCardNow(
  body: FinalizeBody,
  contactId: string,
): Promise<Record<string, unknown> | null> {
  const monthly = body.frequency === "Mensual";
  const firstName = capitalizeName(body.personal.firstName);
  const lastName = capitalizeName(body.personal.lastName);

  const opportunityId = await createOffsiteOpportunity({
    contactId,
    amount: body.amount,
    name: `${firstName} ${lastName} - Donación con tarjeta`,
    stageName: IMMEDIATE_CARD_OPPORTUNITY.pendingStage,
    fields: IMMEDIATE_CARD_OPPORTUNITY.fields,
    campaign: body.campaign ?? null,
  });

  const orgName = useRuntimeConfig().public.orgName as string;
  let charge: Awaited<ReturnType<typeof chargeCardInBinaryMode>>;
  try {
    charge = await chargeCardInBinaryMode({
      paymentMethodId: body.paymentMethodToken.id,
      amount: body.amount,
      description: orgName ? `Donación a ${orgName}` : "Donación",
      opportunityId,
      customerName: `${firstName} ${lastName}`,
      customerEmail: body.personal.email,
      customerIdentificationNumber: body.dni.trim(),
    });
  } catch (error) {
    await discardOpportunity(opportunityId);
    throw error;
  }

  if (charge.outcome === "unsupported") {
    await discardOpportunity(opportunityId);
    return null;
  }

  if (charge.outcome === "rejected") {
    await setOpportunityStage(opportunityId, IMMEDIATE_CARD_OPPORTUNITY.lostStage);
    throw new FlowRequestError(
      charge.responseMessage
        ? `Tu tarjeta fue rechazada: ${charge.responseMessage}`
        : "Tu tarjeta fue rechazada. Probá con otra tarjeta o con tu CBU.",
      402,
    );
  }

  if (charge.outcome === "other") {
    console.error("[alta-donante-ong] unexpected binary payment status", {
      paymentId: charge.paymentId,
      status: charge.status,
      opportunityId,
    });
    throw new FlowRequestError(
      "Estamos confirmando tu pago. Si se debitó, escribinos.",
      409,
    );
  }

  await setOpportunityStage(opportunityId, IMMEDIATE_CARD_OPPORTUNITY.paidStage);
  if (!monthly) {
    return { opportunityId, paymentId: charge.paymentId };
  }
  const recurring = await createDonationChain({
    contactId,
    amount: body.amount,
    frequency: "Mensual",
    paymentMethodToken: body.paymentMethodToken,
    recurringStartDate: firstDayOfNextMonth(),
    schema: CRUZ_ROJA_SCHEMA,
  });
  return { opportunityId, paymentId: charge.paymentId, recurring };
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
      if (body.paymentMethodToken.type === "card") {
        const charged = await chargeCardNow(body, contactId);
        if (charged) return { error: false, data: charged };
      }
      const result = await createDonationChain({
        contactId,
        amount: body.amount,
        frequency: body.frequency,
        paymentMethodToken: body.paymentMethodToken,
        campaign: body.campaign ?? null,
        documentNumber: body.dni.trim(),
        schema: CRUZ_ROJA_SCHEMA,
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
      if (opportunity.stageName !== MERCADOPAGO_OPPORTUNITY.paidStage) {
        await setOpportunityStage(
          opportunity.id,
          MERCADOPAGO_OPPORTUNITY.paidStage,
        );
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
        schema: CRUZ_ROJA_SCHEMA,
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
