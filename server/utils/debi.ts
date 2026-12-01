import { FlowRequestError } from "~/server/utils/salesforce";

/**
 * Minimal client for the Debi public API, authenticated with the account's
 * secret key (`DEBI_SECRET_KEY`). Server-side only: the secret key must never
 * reach the browser.
 *
 * Only what the Mercado Pago checkout needs: create a payment session limited
 * to Mercado Pago, and read it back when the donor returns.
 */

export type DebiSession = {
  id: string;
  amount: number | null;
  kind: string;
  public_uri: string;
  /** Includes the `session_id` Debi appends to the URL we sent. */
  success_url: string;
  resource?: {
    status: string;
    amount: number;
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
    throw new FlowRequestError(init.failureMessage, 502);
  }
  return json.data;
}

/**
 * The checkout page only prefills name and email from an existing customer
 * (`customer_id`); the loose `customer_name` / `customer_email` fields of a
 * session are stored but not shown. So the donor is created as a customer
 * first.
 */
export async function createMercadoPagoSession(input: {
  amount: number;
  description: string;
  successUrl: string;
  customerName: string;
  customerEmail: string;
  customerIdentificationNumber: string;
}): Promise<DebiSession> {
  const failureMessage =
    "No pudimos iniciar el pago con Mercado Pago. Probá con tarjeta o CBU.";
  const customer = await debiRequest<{ id: string }>("/customers", {
    method: "POST",
    body: {
      name: input.customerName,
      email: input.customerEmail,
      identification_number: input.customerIdentificationNumber,
    },
    failureMessage,
  });
  return debiRequest<DebiSession>("/sessions", {
    method: "POST",
    body: {
      kind: "payment",
      amount: input.amount,
      description: input.description,
      success_url: input.successUrl,
      customer_id: customer.id,
      payment_method_types: ["mercadopago"],
    },
    failureMessage,
  });
}

export function getDebiSession(sessionId: string): Promise<DebiSession> {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) {
    throw new FlowRequestError("La sesión de pago no es válida.", 400);
  }
  return debiRequest<DebiSession>(`/sessions/${sessionId}`, {
    method: "GET",
    failureMessage:
      "No pudimos confirmar tu pago con Mercado Pago. Si se debitó, escribinos.",
  });
}
