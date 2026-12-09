<script setup lang="ts">
/**
 * Flow: "alta-donante-ong" — alta de donante con el estilo de la web de la ONG.
 *
 * URL: /flow/alta-donante-ong
 *
 * Ejemplo de cómo llevar a este repo un formulario que una organización
 * ya tiene embebido en su web, respetando su formato y sus colores. Está
 * basado en el formulario de donación de Cruz Roja Argentina:
 *
 *   Paso 1 — nombre, apellido, fecha de nacimiento, email y celular.
 *   Paso 2 — frecuencia y monto (dropdowns), tarjeta o CBU o Mercado Pago,
 *            y DNI.
 *
 * Con Mercado Pago el donante paga directo en Mercado Pago y vuelve a esta
 * misma página (`?opp=…&payment_id=…&status=…`). Si la donación es
 * mensual, al volver se le pide tarjeta o CBU para los meses siguientes.
 *
 * Los colores y la tipografía viven solo en este archivo (bloque
 * `<style scoped>` al final): sobreescriben las variables CSS de
 * `assets/css/main.css` dentro de `.ong-theme`, así que los demás flows
 * no cambian. El elemento de pago de Debi toma esas mismas variables.
 *
 * A diferencia de `alta-donante`, el paso 1 no escribe en Salesforce: el
 * Contact se busca por email o DNI, y el DNI se pide en el paso 2, así que
 * todo se resuelve en el submit final.
 *
 * Para adaptarlo a otra organización: cambiá las variables de `.ong-theme`
 * y `.ong-payment`, el color de fondo en `useHead`, el copy y los montos.
 *
 * El endpoint del servidor está en `server/api/flow/alta-donante-ong.post.ts`.
 */
import { computed, onMounted, ref } from "vue";
import MultiStepFlow from "~/components/flow/MultiStepFlow.vue";
import PersonalDataStep, {
  type PersonalData,
} from "~/components/steps/PersonalDataStep.vue";
import AmountStep, {
  type AmountData,
} from "~/components/steps/AmountStep.vue";
import PaymentMethodStep, {
  type PaymentData,
} from "~/components/steps/PaymentMethodStep.vue";
import IdentificationStep, {
  type IdentificationData,
} from "~/components/steps/IdentificationStep.vue";
import { useDebiClient } from "~/composables/useDebiClient";
import { useFlowState } from "~/composables/useFlowState";
import { transformBirthDateToISO } from "~/composables/formatters";

definePageMeta({
  flowTitle: "Alta de donante (estilo ONG)",
  flowDescription:
    "Wizard de 2 pasos con el formato y los colores de la web de la organización (ejemplo basado en Cruz Roja Argentina): datos personales y, después, frecuencia + monto en dropdowns, tarjeta o CBU y DNI.",
});

const BRAND_BACKGROUND = "#E32219";

useHead({
  title: "Doná",
  bodyAttrs: { style: `background: ${BRAND_BACKGROUND}` },
});

const route = useRoute();
const campaign = computed(() => {
  const q = route.query.campaign;
  return Array.isArray(q) ? String(q[0] ?? "") : String(q ?? "");
});

interface AltaOngState {
  personal: PersonalData;
  amount: AmountData;
  payment: PaymentData;
  ident: IdentificationData;
}

const state = useFlowState<AltaOngState>({
  personal: {
    firstName: "",
    lastName: "",
    birthDate: "",
    email: "",
    phone: "",
    country: "",
    province: "",
  },
  amount: { value: null, frequency: "" },
  payment: { token: null },
  ident: { number: "" },
});

const isSubmitting = ref(false);
const errorMessage = ref<string | null>(null);
const successMessage = ref<string | null>(null);

/** `debi` = tarjeta o CBU con el elemento de Debi; `mercadopago` = checkout de Mercado Pago. */
const paymentChoice = ref<"debi" | "mercadopago">("debi");

/**
 * El elemento de Debi solo muestra los medios que la cuenta tiene habilitados,
 * así que el copy dice "CBU" solo si la cuenta lo acepta.
 */
const acceptsCbu = ref(false);
const debiMethodsLabel = computed(() =>
  acceptsCbu.value ? "tarjeta o CBU" : "tarjeta",
);
onMounted(async () => {
  try {
    const methods = await useDebiClient().getSupportedPaymentMethods();
    acceptsCbu.value = !!methods.cbu;
  } catch {
    acceptsCbu.value = false;
  }
});

async function postFlow<T>(body: Record<string, unknown>): Promise<T> {
  const res = await $fetch<{ error: boolean; message?: string; data?: T }>(
    "/api/flow/alta-donante-ong",
    { method: "POST", ignoreResponseError: true, body },
  );
  if (res.error || !res.data) {
    throw new Error(
      res.message ?? "No pudimos completar tu donación. Intentá de nuevo.",
    );
  }
  return res.data;
}

function donorFields() {
  return {
    personal: {
      ...state.value.personal,
      birthDate: transformBirthDateToISO(state.value.personal.birthDate),
    },
    amount: state.value.amount.value,
    frequency: state.value.amount.frequency,
    dni: state.value.ident.number,
    campaign: campaign.value || null,
  };
}

async function onSubmit() {
  errorMessage.value = null;
  if (paymentChoice.value === "debi" && !state.value.payment.token) {
    errorMessage.value = `Completá los datos de tu ${debiMethodsLabel.value}.`;
    return;
  }

  isSubmitting.value = true;
  try {
    if (paymentChoice.value === "mercadopago") {
      const { checkoutUrl } = await postFlow<{ checkoutUrl: string }>({
        stage: "mercadopago",
        ...donorFields(),
      });
      window.location.assign(checkoutUrl);
      return;
    }
    await postFlow({
      stage: "finalize",
      ...donorFields(),
      paymentMethodToken: state.value.payment.token,
    });
    successMessage.value = "¡Gracias por tu donación!";
    isSubmitting.value = false;
  } catch (error) {
    errorMessage.value =
      error instanceof Error
        ? error.message
        : "No pudimos completar tu donación.";
    isSubmitting.value = false;
  }
}

/**
 * Vuelta de Mercado Pago: Debi redirige a esta misma página con `opp` (que
 * pusimos en la `return_url`), `payment_id` y `status`. El `status` de la URL
 * no se usa: el servidor verifica el pago con Debi antes de marcar nada.
 */
const mercadoPagoReturn = computed(() => {
  const paymentId = route.query.payment_id;
  const opportunityId = route.query.opp;
  return typeof paymentId === "string" && typeof opportunityId === "string"
    ? { paymentId, opportunityId }
    : null;
});
const mercadoPagoPhase = ref<"confirming" | "recurring" | "done" | "error">(
  "confirming",
);
const recurringPayment = ref<PaymentData>({ token: null });
const recurringStepRef = ref<InstanceType<typeof PaymentMethodStep> | null>(
  null,
);

onMounted(async () => {
  if (!mercadoPagoReturn.value) return;
  try {
    const { needsRecurring } = await postFlow<{ needsRecurring: boolean }>({
      stage: "mercadopago-confirm",
      ...mercadoPagoReturn.value,
    });
    mercadoPagoPhase.value = needsRecurring ? "recurring" : "done";
  } catch (error) {
    errorMessage.value =
      error instanceof Error ? error.message : "No pudimos confirmar tu pago.";
    mercadoPagoPhase.value = "error";
  }
});

async function onSaveRecurring() {
  errorMessage.value = null;
  const validation = await recurringStepRef.value?.validate();
  if (!validation?.ok || !recurringPayment.value.token) return;

  isSubmitting.value = true;
  try {
    await postFlow({
      stage: "mercadopago-recurring",
      ...mercadoPagoReturn.value,
      paymentMethodToken: recurringPayment.value.token,
    });
    mercadoPagoPhase.value = "done";
  } catch (error) {
    errorMessage.value =
      error instanceof Error
        ? error.message
        : "No pudimos guardar tu medio de pago.";
  } finally {
    isSubmitting.value = false;
  }
}
</script>

<template>
  <div class="ong-theme">
    <main class="mx-auto w-full max-w-xl px-4 py-8 sm:px-6">
      <header class="mb-6 text-center">
        <p class="text-base text-white">Completá este formulario</p>
        <h1 class="mt-3 text-4xl font-medium text-white sm:text-5xl">
          Transformá realidades
        </h1>
        <span class="mx-auto mt-3 block h-px w-10 bg-white" aria-hidden="true" />
      </header>

      <div
        v-if="mercadoPagoReturn"
        class="rounded-[10px] bg-white p-4 text-neutral-900"
      >
        <p v-if="mercadoPagoPhase === 'confirming'" class="text-sm">
          Estamos confirmando tu pago con Mercado Pago…
        </p>
        <template v-else-if="mercadoPagoPhase === 'recurring'">
          <p class="text-sm font-semibold">
            ¡Gracias! Recibimos tu primera donación.
          </p>
          <p class="mt-1 text-sm">
            Para que tu donación siga todos los meses, dejá tu {{ debiMethodsLabel }}.
            El próximo cobro es el mes que viene.
          </p>
          <div class="ong-payment mt-4">
            <PaymentMethodStep
              ref="recurringStepRef"
              v-model="recurringPayment"
              title="Medio de pago"
              :description="`Ingresá los datos de tu ${debiMethodsLabel}.`"
              :disabled="isSubmitting"
            />
          </div>
          <button
            type="button"
            class="ong-button mt-4"
            :disabled="isSubmitting"
            @click="onSaveRecurring"
          >
            {{ isSubmitting ? "Guardando…" : "Guardar" }}
          </button>
        </template>
        <template v-else-if="mercadoPagoPhase === 'done'">
          <p class="text-sm font-semibold">¡Gracias por tu donación!</p>
          <p class="mt-1 text-sm">
            Recibirás un email con los detalles de tu donación.
          </p>
        </template>
        <p v-else class="text-sm font-semibold">
          No pudimos confirmar tu pago con Mercado Pago.
        </p>
      </div>

      <div
        v-else-if="successMessage"
        class="rounded-[10px] bg-white p-4 text-neutral-900"
      >
        <p class="text-sm font-semibold">{{ successMessage }}</p>
        <p class="mt-1 text-sm">
          Recibirás un email con los detalles de tu donación.
        </p>
      </div>

      <MultiStepFlow
        v-else
        :steps="2"
        action-label="Donar"
        next-label="Siguiente"
        back-label="Anterior"
        :is-submitting="isSubmitting"
        :is-submitted="!!successMessage"
        @submit="onSubmit"
      >
        <template #step-1>
          <PersonalDataStep
            v-model="state.personal"
            :step-index="1"
            title="Tus datos"
            description="Los usamos solo para registrar tu donación."
            :include-country="false"
            :include-province="false"
            :disabled="isSubmitting"
          />
        </template>

        <template #step-2>
          <AmountStep
            v-model="state.amount"
            :step-index="2"
            mode="select"
            title="Tu donación"
            description="Elegí cada cuánto y cuánto querés donar."
            :presets="[10000, 5000, 3000, 1000]"
            :frequencies="[
              { value: 'Mensual', label: 'Todos los meses' },
              { value: 'Única vez', label: 'Por única vez' },
            ]"
            :disabled="isSubmitting"
          />

          <div class="ong-payment">
            <div class="ong-choice" role="radiogroup" aria-label="Medio de pago">
              <button
                type="button"
                role="radio"
                :aria-checked="paymentChoice === 'debi'"
                :disabled="isSubmitting"
                @click="paymentChoice = 'debi'"
              >
                {{ acceptsCbu ? "Tarjeta o CBU" : "Tarjeta" }}
              </button>
              <button
                type="button"
                role="radio"
                :aria-checked="paymentChoice === 'mercadopago'"
                :disabled="isSubmitting"
                @click="paymentChoice = 'mercadopago'"
              >
                Mercado Pago
              </button>
            </div>
            <PaymentMethodStep
              v-if="paymentChoice === 'debi'"
              v-model="state.payment"
              :step-index="2"
              title="Medio de pago"
              :description="`Ingresá los datos de tu ${debiMethodsLabel}.`"
              :disabled="isSubmitting"
            />
            <p v-else class="mt-3 text-sm text-neutral-700">
              Al tocar "Donar" te llevamos a Mercado Pago para completar el
              pago.
              <template v-if="state.amount.frequency === 'Mensual'">
                Al volver te vamos a pedir una {{ debiMethodsLabel }} para los próximos
                meses.
              </template>
            </p>
          </div>

          <IdentificationStep
            v-model="state.ident"
            :step-index="2"
            mode="DNI"
            label="DNI"
            placeholder="23554134"
            :disabled="isSubmitting"
          />
        </template>
      </MultiStepFlow>

      <p v-if="errorMessage" class="mt-4 text-sm text-red-600" role="alert">
        {{ errorMessage }}
      </p>
    </main>
  </div>
</template>

<style scoped>
/*
  Brand palette for this flow only. Inputs stay white with dark text;
  labels, headings and helper text turn white over the brand background.
*/
.ong-theme {
  --background: #ffffff;
  --foreground: #3d3d3d;
  --primary: #000000;
  --primary-foreground: #ffffff;
  --muted: #fafafa;
  --muted-foreground: #ffffff;
  --border: #ffffff;
  --input: #ffffff;
  --ring: #000000;
  --font-sans-stack: "Helvetica Neue", Helvetica, Arial, sans-serif;

  font-family: var(--font-sans-stack);
}

.ong-theme :deep(h2) {
  color: #ffffff;
}

.ong-theme :deep(input::placeholder) {
  color: #c4c4c4;
}

.ong-theme :deep(input),
.ong-theme :deep(select) {
  border-radius: 10px;
}

/* Error lines would be red on red; show them in white instead. */
.ong-theme :deep(.text-red-600) {
  color: #ffffff;
  font-weight: 600;
}

/* Grey payment block, like the card/CBU box on the organization's site. */
.ong-theme .ong-payment {
  --muted-foreground: #575757;
  --border: #c4c4c4;

  background: #dddddd;
  border-radius: 10px;
  padding: 1rem;
}

.ong-theme .ong-payment :deep(h2) {
  color: #000000;
}

.ong-theme .ong-payment :deep(.text-red-600) {
  color: #b91c1c;
}

/* Two-option switch between Debi's card/CBU element and Mercado Pago. */
.ong-theme .ong-choice {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0.5rem;
  margin-bottom: 1rem;
}

.ong-theme .ong-choice button {
  border: 1px solid #c4c4c4;
  border-radius: 10px;
  background: #ffffff;
  color: #3d3d3d;
  padding: 0.75rem;
  font-weight: 600;
}

.ong-theme .ong-choice button[aria-checked="true"] {
  border-color: #000000;
  background: #000000;
  color: #ffffff;
}

.ong-theme .ong-button {
  width: 100%;
  border-radius: 10px;
  background: #000000;
  color: #ffffff;
  padding: 0.75rem;
  font-weight: 600;
}

.ong-theme .ong-button:disabled {
  opacity: 0.6;
}
</style>
