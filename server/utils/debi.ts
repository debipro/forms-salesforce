import { FlowRequestError } from "~/server/utils/salesforce";

/**
 * Minimal client for the Debi public API, authenticated with the account's
 * secret key (`DEBI_SECRET_KEY`). Server-side only: the secret key must never
 * reach the browser.
 *
 * Covers the Mercado Pago payment (created with a `return_url`, then read back
 * when the donor returns) and the immediate card charge in binary mode.
 */

/** A failed Debi request, with the API's validation errors when it sent them. */
export class DebiRequestError extends FlowRequestError {
  constructor(
    message: string,
    readonly debiStatus: number,
    readonly errors: Record<string, string[]>,
  ) {
    super(message, 502);
  }
}

export type DebiPayment = {
  id: string;
  status: string;
  amount: number;
  /** The URL we sent; Debi appends `payment_id` and `status` when redirecting. */
  return_url: string | null;
  next_action: {
    type: string;
    redirect_to_url?: { url: string };
  } | null;
};

function apiBaseUrl(secretKey: string): string {
  return secretKey.startsWith("sk_live")
    ? "https://api.debi.pro/v1"
    : "https://api.debi-test.pro/v1";
}

function secretKey(): string {
  const key = useRuntimeConfig().debiSecretKey as string | undefined;
  if (!key) {
    throw new FlowRequestError(
      "Falta configurar DEBI_SECRET_KEY para pagar con Mercado Pago.",
      500,
    );
  }
  return key;
}

async function debiRequest<T>(
  path: string,
  init: {
    method: "GET" | "POST";
    body?: Record<string, unknown>;
    failureMessage: string;
  },
): Promise<T> {
  const key = secretKey();
  const response = await fetch(`${apiBaseUrl(key)}${path}`, {
    method: init.method,
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const json = (await response.json().catch(() => null)) as {
    data?: T;
    message?: string;
    errors?: Record<string, string[]>;
  } | null;

  if (!response.ok || !json?.data) {
    console.error("[debi] request failed", {
      path,
      status: response.status,
      message: json?.message,
      errors: json?.errors,
    });
    throw new DebiRequestError(
      init.failureMessage,
      response.status,
      json?.errors ?? {},
    );
  }
  return json.data;
}

type DebiCustomerInput = {
  customerName: string;
  customerEmail: string;
  customerIdentificationNumber: string;
};

function createCustomer(
  input: DebiCustomerInput,
  failureMessage: string,
): Promise<{ id: string }> {
  return debiRequest<{ id: string }>("/customers", {
    method: "POST",
    body: {
      name: input.customerName,
      email: input.customerEmail,
      identification_number: input.customerIdentificationNumber,
    },
    failureMessage,
  });
}

/**
 * Creates a Mercado Pago payment without a checkout session, so the donor goes
 * straight to Mercado Pago and back. Returns the Mercado Pago URL. After the
 * donor pays or leaves, Debi redirects to `returnUrl` with `payment_id` and
 * `status` added; that status is only a hint, so confirm with `getDebiPayment`.
 */
export async function createMercadoPagoPayment(input: DebiCustomerInput & {
  amount: number;
  description: string;
  returnUrl: string;
  opportunityId: string;
}): Promise<string> {
  const failureMessage =
    "No pudimos iniciar el pago con Mercado Pago. Probá con tarjeta o CBU.";
  const customer = await createCustomer(input, failureMessage);
  const paymentMethod = await debiRequest<{ id: string }>("/payment_methods", {
    method: "POST",
    body: { type: "mercadopago", customer_id: customer.id },
    failureMessage,
  });
  const payment = await debiRequest<DebiPayment>("/payments", {
    method: "POST",
    body: {
      customer_id: customer.id,
      payment_method_id: paymentMethod.id,
      amount: input.amount,
      description: input.description,
      return_url: input.returnUrl,
      metadata: {
        salesforce_object: "Opportunity",
        salesforce_record_id: input.opportunityId,
      },
    },
    failureMessage,
  });
  const checkoutUrl = payment.next_action?.redirect_to_url?.url;
  if (!checkoutUrl) {
    console.error("[debi] Mercado Pago payment without redirect", {
      paymentId: payment.id,
      status: payment.status,
    });
    throw new FlowRequestError(failureMessage, 502);
  }
  return checkoutUrl;
}

export function getDebiPayment(paymentId: string): Promise<DebiPayment> {
  if (!/^[A-Za-z0-9_-]+$/.test(paymentId)) {
    throw new FlowRequestError("El pago no es válido.", 400);
  }
  return debiRequest<DebiPayment>(`/payments/${paymentId}`, {
    method: "GET",
    failureMessage:
      "No pudimos confirmar tu pago con Mercado Pago. Si se debitó, escribinos.",
  });
}

export type BinaryCardCharge =
  | { outcome: "unsupported" }
  | { outcome: "approved" | "rejected" | "other"; paymentId: string; status: string; responseMessage: string | null };

/**
 * Charges a tokenized card right away with `binary_mode: true`, so Debi
 * answers approved or rejected in the same request.
 *
 * `unsupported` means Debi has no gateway that can do it: the account does
 * not support binary mode (422 on `binary_mode`) or no binary gateway takes
 * this card (422 on `payment_method_id`, "Cannot find gateway for …"). No
 * payment was created, so the caller can fall back to the regular channel.
 *
 * The payment method is not attached to the new customer, so the TuCuota
 * package can still attach it to its own customer later.
 */
export async function chargeCardInBinaryMode(input: DebiCustomerInput & {
  paymentMethodId: string;
  amount: number;
  description: string;
  opportunityId: string;
}): Promise<BinaryCardCharge> {
  const failureMessage =
    "No pudimos procesar el pago con tu tarjeta. Intentá de nuevo.";
  const customer = await createCustomer(input, failureMessage);
  try {
    const payment = await debiRequest<{
      id: string;
      status: string;
      response_message: string | null;
    }>("/payments", {
      method: "POST",
      body: {
        customer_id: customer.id,
        payment_method_id: input.paymentMethodId,
        amount: input.amount,
        description: input.description,
        binary_mode: true,
        metadata: {
          salesforce_object: "Opportunity",
          salesforce_record_id: input.opportunityId,
        },
      },
      failureMessage,
    });
    const outcome =
      payment.status === "approved" || payment.status === "rejected"
        ? payment.status
        : "other";
    return {
      outcome,
      paymentId: payment.id,
      status: payment.status,
      responseMessage: payment.response_message,
    };
  } catch (error) {
    if (
      error instanceof DebiRequestError &&
      error.debiStatus === 422 &&
      (error.errors.binary_mode ||
        error.errors.payment_method_id?.some((message) =>
          message.startsWith("Cannot find gateway"),
        ))
    ) {
      return { outcome: "unsupported" };
    }
    throw error;
  }
}
