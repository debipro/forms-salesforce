/**
 * Everything in Salesforce that changes from one org to another: custom
 * field names and picklist values the flows write. NPSP (`npe01__`,
 * `npe03__`, `npsp__`) and TCPagos (`TCPagos__`) fields are the same in
 * every org and stay in `server/utils/salesforce.ts`.
 *
 * To adapt the flows to your org, edit the `default` preset (or add your
 * own and select it with `SF_ORG_PRESET`).
 */
export type OrgConfig = {
  contact: {
    /** Value of the NPSP `npe01__Preferred_Email__c` picklist for the home email. */
    preferredEmailValue: string;
    /** Field that receives the donor's DNI / CUIT. */
    documentField: string;
    /** Also receives the document, only while empty; `null` if the org has no such field. */
    cuitField: string | null;
  };
  opportunity: {
    stageName: string;
    /** DeveloperName of the Opportunity RecordType; `null` uses the user's default. */
    recordTypeDeveloperName: string | null;
    /** Field for the document on one-time gifts; `null` to skip it. */
    documentField: string | null;
    /** One-time gifts made after this day of the month close on the 1st of next month. */
    lastChargeDayOfMonth: number;
    /** Must include whatever makes the org create the TuCuota charge. */
    fields: Record<string, string>;
  };
  recurring: {
    /** Recurring Donation lookup to `TCPagos__Payment_Method__c`. */
    paymentMethodField: string;
    /** Must include whatever makes the org charge it through TuCuota. */
    fields: Record<string, string>;
    /** Checkbox that asks the org for a current-month Opportunity, set only between these days. */
    currentMonthOpportunity: { field: string; fromDay: number; toDay: number } | null;
  };
  /** Written when a closed Recurring Donation goes back to Active; fields missing in the org are skipped. */
  reactivation: {
    fields: Record<string, string>;
    dateField: string | null;
  };
  /** How the org records a gift paid with Mercado Pago; `null` if it does not take Mercado Pago. */
  mercadoPago: {
    /** Must not be the marker that makes the org create the TuCuota charge. */
    fields: Record<string, string>;
    pendingStage: string;
    paidStage: string;
  } | null;
};

const ORG_PRESETS: Record<string, OrgConfig> = {
  default: {
    contact: {
      preferredEmailValue: "Particular",
      documentField: "N_de_documento__c",
      cuitField: "CUIT__c",
    },
    opportunity: {
      stageName: "Pledged",
      recordTypeDeveloperName: "General",
      documentField: "CUIT__c",
      lastChargeDayOfMonth: 25,
      fields: { procesador_de_pagos__c: "TuCuota" },
    },
    recurring: {
      paymentMethodField: "Metodo_de_Pago__c",
      fields: {
        Procesador_de_pagos__c: "TuCuota",
        npsp__Day_of_Month__c: "1",
        npsp__RecurringType__c: "Open",
        npsp__Status__c: "Active",
      },
      currentMonthOpportunity: {
        field: "Crear_oportunidad_mes_en_curso__c",
        fromDay: 2,
        toDay: 20,
      },
    },
    reactivation: {
      fields: {
        Tipo_de_reactivacion__c: "Recupero",
        Sede_que_reactiva__c: "Oficina Nacional",
      },
      dateField: "Fecha_de_la_reactivaci_n__c",
    },
    mercadoPago: null,
  },

  "cruz-roja": {
    contact: {
      preferredEmailValue: "Personal",
      documentField: "DNI__c",
      cuitField: null,
    },
    opportunity: {
      stageName: "Pledged",
      recordTypeDeveloperName: null,
      documentField: null,
      lastChargeDayOfMonth: 25,
      fields: { Plataforma_de_pago__c: "TuCuota" },
    },
    recurring: {
      paymentMethodField: "Metodo_de_Pago__c",
      fields: {
        Plataforma_de_pago__c: "TuCuota",
        npsp__Day_of_Month__c: "1",
        npsp__RecurringType__c: "Open",
        npsp__Status__c: "Active",
      },
      currentMonthOpportunity: null,
    },
    reactivation: {
      fields: {
        Tipo_de_reactivacion__c: "Recupero",
        Sede_que_reactiva__c: "Oficina Nacional",
      },
      dateField: "Fecha_de_la_reactivaci_n__c",
    },
    mercadoPago: {
      fields: { Plataforma_de_pago__c: "Mercadopago" },
      pendingStage: "Pledged",
      paidStage: "Closed Won",
    },
  },

  techo: {
    contact: {
      preferredEmailValue: "Particular",
      documentField: "DNI__c",
      cuitField: null,
    },
    opportunity: {
      stageName: "Pledged",
      recordTypeDeveloperName: null,
      documentField: null,
      lastChargeDayOfMonth: 20,
      fields: { procesador_de_pagos__c: "TuCuota" },
    },
    recurring: {
      paymentMethodField: "Metodo_de_Pago__c",
      fields: {
        Procesador_de_pagos__c: "TuCuota",
        npsp__Day_of_Month__c: "1",
        npsp__RecurringType__c: "Open",
        npsp__Status__c: "Active",
      },
      currentMonthOpportunity: {
        field: "Crear_oportunidad_para_este_mes__c",
        fromDay: 2,
        toDay: 20,
      },
    },
    reactivation: {
      fields: {
        Tipo_de_reactivacion__c: "Recupero",
        Sede_que_reactiva__c: "Oficina Nacional",
      },
      dateField: "Fecha_de_la_reactivaci_n__c",
    },
    mercadoPago: null,
  },
};

export function orgPreset(presetName: string): OrgConfig {
  const preset = ORG_PRESETS[presetName];
  if (!preset) {
    throw new Error(
      `SF_ORG_PRESET="${presetName}" no existe. Opciones: ${Object.keys(ORG_PRESETS).join(", ")}.`,
    );
  }
  return preset;
}

/** The preset named by `SF_ORG_PRESET`, or `default` when it is not set. */
export function orgConfig(): OrgConfig {
  return orgPreset((useRuntimeConfig().sfOrgPreset as string | undefined) || "default");
}
