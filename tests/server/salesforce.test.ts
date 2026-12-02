import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DebiPaymentToken } from "~/composables/useDebiClient";

const salesforce = vi.hoisted(() => ({
  writes: [] as Array<{
    sobject: string;
    operation: "create" | "update";
    payload: Record<string, unknown>;
  }>,
  queries: [] as string[],
  recurringFields: [] as string[],
  recordsFor: (_soql: string): unknown[] => [],
}));

vi.mock("jsforce", () => ({
  Connection: class {
    async query(soql: string) {
      salesforce.queries.push(soql);
      return { records: salesforce.recordsFor(soql) };
    }

    sobject(name: string) {
      return {
        create: async (payload: Record<string, unknown>) => {
          salesforce.writes.push({ sobject: name, operation: "create", payload });
          return { success: true, id: `${name}-new` };
        },
        update: async (payload: Record<string, unknown>) => {
          salesforce.writes.push({ sobject: name, operation: "update", payload });
          return { success: true, id: payload.Id };
        },
        destroy: async () => [],
        describe: async () => ({
          fields: salesforce.recurringFields.map((field) => ({ name: field })),
        }),
      };
    }
  },
}));

const cardToken = {
  id: "pm_test",
  type: "card",
  card: { last_four_digits: "4242", network: "visa", funding: "credit" },
} as unknown as DebiPaymentToken;

let orgPreset: string | undefined;

function writesTo(sobject: string, operation: "create" | "update") {
  return salesforce.writes
    .filter((write) => write.sobject === sobject && write.operation === operation)
    .map((write) => write.payload);
}

async function loadSalesforce() {
  return import("~/server/utils/salesforce");
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-10T15:00:00Z"));

  salesforce.writes = [];
  salesforce.queries = [];
  salesforce.recurringFields = [];
  salesforce.recordsFor = (soql) => {
    if (soql.includes("FROM RecordType")) return [{ Id: "012-record-type" }];
    if (soql.includes("FROM Contact WHERE Id")) {
      return [{ AccountId: "001-account", CUIT__c: null }];
    }
    return [];
  };

  orgPreset = undefined;
  vi.stubGlobal("useRuntimeConfig", () => ({
    sfLoginUrl: "https://login.salesforce.com",
    sfInstanceUrl: "https://example.my.salesforce.com",
    sfRefreshToken: "refresh-token",
    sfOrgPreset: orgPreset,
  }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ access_token: "access-token" }),
    })),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("default org fields", () => {
  it("creates a monthly alta with the TuCuota processor and the document on the Contact", async () => {
    const { createDonationChain } = await loadSalesforce();

    await createDonationChain({
      contactId: "003-contact",
      amount: 5000,
      frequency: "Mensual",
      paymentMethodToken: cardToken,
      documentNumber: "20304050",
    });

    expect(writesTo("Contact", "update")).toEqual([
      { Id: "003-contact", N_de_documento__c: "20304050", CUIT__c: "20304050" },
    ]);
    expect(writesTo("npe03__Recurring_Donation__c", "create")).toEqual([
      expect.objectContaining({
        npe03__Amount__c: 5000,
        Metodo_de_Pago__c: "TCPagos__Payment_Method__c-new",
        Procesador_de_pagos__c: "TuCuota",
        npsp__Day_of_Month__c: "1",
        npsp__RecurringType__c: "Open",
        npsp__Status__c: "Active",
        npsp__StartDate__c: "2026-12-10",
        Crear_oportunidad_mes_en_curso__c: true,
      }),
    ]);
  });

  it("creates a one-time alta as a Pledged General Opportunity with the document", async () => {
    const { createDonationChain } = await loadSalesforce();

    await createDonationChain({
      contactId: "003-contact",
      amount: 5000,
      frequency: "Única vez",
      paymentMethodToken: cardToken,
      documentNumber: "20304050",
    });

    expect(
      salesforce.queries.some((soql) => soql.includes("DeveloperName = 'General'")),
    ).toBe(true);
    expect(writesTo("Opportunity", "create")).toEqual([
      expect.objectContaining({
        StageName: "Pledged",
        CloseDate: "2026-12-10",
        Amount: 5000,
        TCPagos__payment_method__c: "TCPagos__Payment_Method__c-new",
        procesador_de_pagos__c: "TuCuota",
        RecordTypeId: "012-record-type",
        CUIT__c: "20304050",
      }),
    ]);
  });

  it("marks the home email as the preferred one on a new Contact", async () => {
    const { findOrCreateContact } = await loadSalesforce();

    await findOrCreateContact({
      personal: {
        firstName: "Ana",
        lastName: "Pérez",
        email: "ana@example.com",
        phone: "1155556666",
      },
    });

    expect(writesTo("Contact", "create")).toEqual([
      expect.objectContaining({
        npe01__HomeEmail__c: "ana@example.com",
        npe01__Preferred_Email__c: "Particular",
        npe01__PreferredPhone__c: "Mobile",
      }),
    ]);
  });

  it("fills the reactivation fields the org has when a closed Recurring Donation comes back", async () => {
    const { submitUpdateRecurring } = await loadSalesforce();
    salesforce.recurringFields = [
      "Tipo_de_reactivacion__c",
      "Sede_que_reactiva__c",
      "Fecha_de_la_reactivaci_n__c",
    ];

    await submitUpdateRecurring({
      rdId: "a09000000000001",
      amount: 7000,
      frequency: "Mensual",
      paymentMethodToken: cardToken,
      record: {
        recurringDonationId: "a09000000000001",
        recurringAmount: 5000,
        recurringStatus: "Closed",
        recurringInstallmentPeriod: "Monthly",
        recurringPaymentMethodId: null,
        contactId: "003000000000001",
        contactFirstName: "Ana",
        contactLastName: "Pérez",
        contactEmail: "ana@example.com",
      },
    });

    expect(writesTo("npe03__Recurring_Donation__c", "update")).toEqual([
      expect.objectContaining({
        npe03__Amount__c: 7000,
        npsp__Status__c: "Active",
        Metodo_de_Pago__c: "TCPagos__Payment_Method__c-new",
        Tipo_de_reactivacion__c: "Recupero",
        Sede_que_reactiva__c: "Oficina Nacional",
        Fecha_de_la_reactivaci_n__c: "2026-12-10",
      }),
    ]);
  });

  it("converts a one-time gift into a Recurring Donation charged through TuCuota", async () => {
    const { submitConvertToRecurring } = await loadSalesforce();

    await submitConvertToRecurring({
      oppId: "006000000000001",
      amount: 5000,
      frequency: "Mensual",
      paymentMethodToken: cardToken,
      record: {
        opportunityId: "006000000000001",
        opportunityName: "Donación",
        opportunityAmount: 5000,
        contactId: "003000000000001",
        contactFirstName: "Ana",
        contactLastName: "Pérez",
        contactEmail: "ana@example.com",
        existingRecurringId: null,
      },
    });

    expect(writesTo("npe03__Recurring_Donation__c", "create")).toEqual([
      expect.objectContaining({
        Metodo_de_Pago__c: "TCPagos__Payment_Method__c-new",
        Procesador_de_pagos__c: "TuCuota",
        npsp__Day_of_Month__c: "1",
        npsp__Status__c: "Active",
      }),
    ]);
  });
});

describe("cruz-roja org fields", () => {
  beforeEach(() => {
    orgPreset = "cruz-roja";
  });

  it("creates a monthly alta with the TuCuota platform and only the DNI on the Contact", async () => {
    const { createDonationChain } = await loadSalesforce();

    await createDonationChain({
      contactId: "003-contact",
      amount: 5000,
      frequency: "Mensual",
      paymentMethodToken: cardToken,
      documentNumber: "20304050",
    });

    expect(writesTo("Contact", "update")).toEqual([
      { Id: "003-contact", DNI__c: "20304050" },
    ]);
    const [recurring] = writesTo("npe03__Recurring_Donation__c", "create");
    expect(recurring).toMatchObject({
      Plataforma_de_pago__c: "TuCuota",
      npsp__Day_of_Month__c: "1",
      npsp__Status__c: "Active",
    });
    expect(recurring).not.toHaveProperty("Procesador_de_pagos__c");
    expect(recurring).not.toHaveProperty("Crear_oportunidad_mes_en_curso__c");
  });

  it("creates a one-time alta without a RecordType or a document on the Opportunity", async () => {
    const { createDonationChain } = await loadSalesforce();

    await createDonationChain({
      contactId: "003-contact",
      amount: 5000,
      frequency: "Única vez",
      paymentMethodToken: cardToken,
      documentNumber: "20304050",
    });

    expect(salesforce.queries.some((soql) => soql.includes("FROM RecordType"))).toBe(false);
    const [opportunity] = writesTo("Opportunity", "create");
    expect(opportunity).toMatchObject({
      StageName: "Pledged",
      Plataforma_de_pago__c: "TuCuota",
    });
    expect(opportunity).not.toHaveProperty("procesador_de_pagos__c");
    expect(opportunity).not.toHaveProperty("CUIT__c");
    expect(opportunity).not.toHaveProperty("RecordTypeId");
  });

  it("looks the donor up by DNI and creates the Contact with the Personal email preference", async () => {
    const { resolveContactByEmailOrDocument } = await loadSalesforce();

    await resolveContactByEmailOrDocument({
      personal: {
        firstName: "Ana",
        lastName: "Pérez",
        email: "ana@example.com",
        phone: "",
      },
      documentNumber: "20304050",
    });

    expect(
      salesforce.queries.some((soql) => soql.includes("DNI__c = '20304050'")),
    ).toBe(true);
    expect(writesTo("Contact", "create")).toEqual([
      expect.objectContaining({
        DNI__c: "20304050",
        npe01__Preferred_Email__c: "Personal",
      }),
    ]);
  });
});

describe("techo org fields", () => {
  beforeEach(() => {
    orgPreset = "techo";
  });

  it("creates a monthly alta with the TuCuota processor, the DNI and this month's Opportunity", async () => {
    const { createDonationChain } = await loadSalesforce();

    await createDonationChain({
      contactId: "003-contact",
      amount: 5000,
      frequency: "Mensual",
      paymentMethodToken: cardToken,
      documentNumber: "20304050",
    });

    expect(writesTo("Contact", "update")).toEqual([
      { Id: "003-contact", DNI__c: "20304050" },
    ]);
    const [recurring] = writesTo("npe03__Recurring_Donation__c", "create");
    expect(recurring).toMatchObject({
      Procesador_de_pagos__c: "TuCuota",
      Crear_oportunidad_para_este_mes__c: true,
      npsp__Day_of_Month__c: "1",
      npsp__Status__c: "Active",
    });
    expect(recurring).not.toHaveProperty("Crear_oportunidad_mes_en_curso__c");
  });

  it("closes a one-time alta made after the 20th on the 1st of next month, without a RecordType", async () => {
    vi.setSystemTime(new Date("2026-12-22T15:00:00Z"));
    const { createDonationChain } = await loadSalesforce();

    await createDonationChain({
      contactId: "003-contact",
      amount: 5000,
      frequency: "Única vez",
      paymentMethodToken: cardToken,
      documentNumber: "20304050",
    });

    expect(salesforce.queries.some((soql) => soql.includes("FROM RecordType"))).toBe(false);
    const [opportunity] = writesTo("Opportunity", "create");
    expect(opportunity).toMatchObject({
      StageName: "Pledged",
      CloseDate: "2027-01-01",
      procesador_de_pagos__c: "TuCuota",
    });
    expect(opportunity).not.toHaveProperty("CUIT__c");
    expect(opportunity).not.toHaveProperty("RecordTypeId");
  });
});

describe("explicit org preset", () => {
  it("writes the given preset's fields even when SF_ORG_PRESET points to another org", async () => {
    orgPreset = "default";
    const { createDonationChain } = await loadSalesforce();
    const { orgPreset: presetNamed } = await import("~/server/org.config");

    await createDonationChain({
      contactId: "003-contact",
      amount: 5000,
      frequency: "Mensual",
      paymentMethodToken: cardToken,
      documentNumber: "20304050",
      org: presetNamed("cruz-roja"),
    });

    expect(writesTo("Contact", "update")).toEqual([
      { Id: "003-contact", DNI__c: "20304050" },
    ]);
    const [recurring] = writesTo("npe03__Recurring_Donation__c", "create");
    expect(recurring).toMatchObject({ Plataforma_de_pago__c: "TuCuota" });
    expect(recurring).not.toHaveProperty("Procesador_de_pagos__c");
  });
});

describe("SF_ORG_PRESET", () => {
  it("rejects a preset that does not exist instead of writing default fields", async () => {
    orgPreset = "no-existe";
    const { createDonationChain } = await loadSalesforce();

    await expect(
      createDonationChain({
        contactId: "003-contact",
        amount: 5000,
        frequency: "Mensual",
        paymentMethodToken: cardToken,
      }),
    ).rejects.toThrow('SF_ORG_PRESET="no-existe" no existe');
    expect(salesforce.writes).toEqual([]);
  });
});
