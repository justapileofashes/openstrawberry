import { describe, expect, it } from "vitest";
import {
  ConnectorError,
  createConnectorAction,
  describeWritePlan,
  MAX_FIELD_MAPPINGS,
  parseConnectorActionPayload,
  payloadMatchesPlan,
  planWrite,
  requiresApprovalAlways,
  toConnectorPayload,
  type ConnectorAction,
  type ConnectorActionDraft,
  type ConnectorDescriptor,
  type ExistingRecord,
  type WritePlan
} from "./connectors.js";
import { collectRows, createExtractionSchema, type ExtractionSchema } from "./extraction.js";
import { IpcValidationError } from "./ipc-validation.js";

const schema: ExtractionSchema = createExtractionSchema({
  columns: [
    { id: "email", label: "Email", type: "text", required: true },
    { id: "company", label: "Company", type: "text" },
    { id: "seats", label: "Seats", type: "number" }
  ],
  requireSourceUrl: false
});

const connector: ConnectorDescriptor = {
  id: "crm",
  label: "Example CRM",
  capabilities: ["read", "write"],
  credentialScope: "per-user",
  dataPolicy: "third-party"
};

function action(overrides: Partial<ConnectorActionDraft> = {}): ConnectorAction {
  return createConnectorAction(
    {
      connectorId: "crm",
      operation: "upsert-contact",
      mappings: [
        { sourceColumnId: "email", destinationField: "Email" },
        { sourceColumnId: "company", destinationField: "Company" }
      ],
      ...overrides
    },
    schema
  );
}

function rowsFrom(values: readonly Record<string, unknown>[]) {
  return collectRows(
    schema,
    values.map((entry, index) => ({ rowId: `row-${index}`, values: entry }))
  ).rows;
}

describe("destination fields as object keys", () => {
  /*
   * A destination field is not just a label: it becomes an object key in three
   * places, and a plain object answers for the names on `Object.prototype` as
   * well as its own. The third of these is the one with teeth.
   */
  const DANGEROUS = ["__proto__", "constructor", "prototype"];

  it("refuses a mapping whose destination field is a prototype name", () => {
    for (const name of DANGEROUS) {
      expect(() =>
        action({ mappings: [{ sourceColumnId: "email", destinationField: name }] }),
        name
      ).toThrow(ConnectorError);
    }
  });

  it("refuses a match rule whose destination field is a prototype name", () => {
    /*
     * The match rule decides *which* existing record an update lands in, and its
     * destination field was not validated at all. With `constructor`,
     * `record.fields.constructor` is the same function for every record in
     * existence, so two unrelated rows compare equal and a `create-or-update`
     * writes into somebody else's record.
     */
    for (const name of DANGEROUS) {
      expect(
        () =>
          action({
            writeMode: "create-or-update",
            matchRule: { sourceColumnId: "email", destinationField: name }
          }),
        name
      ).toThrow(ConnectorError);
    }
  });

  it("still accepts an ordinary field name that merely contains one", () => {
    // The refusal is on the exact name, not on a substring: "Constructor Notes"
    // is a perfectly ordinary column in somebody's CRM.
    expect(() =>
      action({ mappings: [{ sourceColumnId: "email", destinationField: "Constructor Notes" }] })
    ).not.toThrow();
    expect(() =>
      action({ mappings: [{ sourceColumnId: "email", destinationField: "prototype_id" }] })
    ).not.toThrow();
  });

  it("trims before deciding, so whitespace cannot smuggle one through", () => {
    expect(() =>
      action({ mappings: [{ sourceColumnId: "email", destinationField: "  __proto__  " }] })
    ).toThrow(ConnectorError);
  });
});

describe("action construction", () => {
  it("refuses a mapping naming a column that is not in the dataset", () => {
    expect(() =>
      action({ mappings: [{ sourceColumnId: "phone", destinationField: "Phone" }] })
    ).toThrow(ConnectorError);
  });

  it("refuses two mappings writing the same destination field", () => {
    expect(() =>
      action({
        mappings: [
          { sourceColumnId: "email", destinationField: "Email" },
          { sourceColumnId: "company", destinationField: "Email" }
        ]
      })
    ).toThrow(ConnectorError);
  });

  it("refuses an action that maps nothing", () => {
    expect(() => action({ mappings: [] })).toThrow(ConnectorError);
  });

  it("refuses more mappings than can be reviewed", () => {
    const mappings = Array.from({ length: MAX_FIELD_MAPPINGS + 1 }, (_unused, index) => ({
      sourceColumnId: "email",
      destinationField: `Field ${index}`
    }));
    expect(() => action({ mappings })).toThrow(ConnectorError);
  });

  /*
   * The central refusal. Without a rule for recognising an existing record,
   * update-only silently becomes a no-op and create-or-update silently becomes a
   * duplicate-record generator - which is the harm the mode exists to avoid.
   */
  it("refuses a mode that can update but cannot recognise an existing record", () => {
    expect(() => action({ writeMode: "create-or-update" })).toThrow(ConnectorError);
    expect(() => action({ writeMode: "update-only" })).toThrow(ConnectorError);
  });

  it("refuses a matching rule naming a column that is not in the dataset", () => {
    expect(() =>
      action({
        writeMode: "create-or-update",
        matchRule: { sourceColumnId: "phone", destinationField: "Email" }
      })
    ).toThrow(ConnectorError);
  });

  it("defaults to the most gated shape when the draft says nothing", () => {
    const built = action();
    expect(built.writeMode).toBe("create-only");
    expect(built.approvalClass).toBe("external-write");
  });

  it("never lets an external write be treated as ungated", () => {
    expect(requiresApprovalAlways("external-write")).toBe(true);
    expect(requiresApprovalAlways("read")).toBe(false);
  });
});

describe("planning", () => {
  it("plans a create for every accepted row when nothing matches", () => {
    const plan = planWrite(
      action(),
      connector,
      rowsFrom([{ email: "a@example.com", company: "Acme" }])
    );

    expect(plan.records[0]).toEqual({
      kind: "create",
      rowId: "row-0",
      fields: { Email: "a@example.com", Company: "Acme" }
    });
    expect(plan.summary.creates).toBe(1);
  });

  /*
   * A flagged row is one the extractor could not fully stand behind. It stays out
   * of the write and is reported, rather than being discovered in the destination.
   */
  it("keeps a row that failed validation out of the write", () => {
    const plan = planWrite(action(), connector, rowsFrom([{ email: "", company: "Acme" }]));

    expect(plan.records[0]).toEqual({
      kind: "skip",
      rowId: "row-0",
      reason: "row-not-accepted"
    });
    expect(plan.summary.creates).toBe(0);
  });

  it("skips rather than creating when update-only finds no match", () => {
    const plan = planWrite(
      action({
        writeMode: "update-only",
        matchRule: { sourceColumnId: "email", destinationField: "Email" }
      }),
      connector,
      rowsFrom([{ email: "new@example.com", company: "Acme" }]),
      []
    );

    expect(plan.records[0]).toMatchObject({ kind: "skip", reason: "no-match" });
  });

  it("skips rather than duplicating when create-only finds a match", () => {
    const existing: readonly ExistingRecord[] = [
      { id: "crm-1", fields: { Email: "a@example.com", Company: "Old" } }
    ];

    const plan = planWrite(
      action({
        writeMode: "create-only",
        matchRule: { sourceColumnId: "email", destinationField: "Email" }
      }),
      connector,
      rowsFrom([{ email: "a@example.com", company: "Acme" }]),
      existing
    );

    expect(plan.records[0]).toMatchObject({ kind: "skip", reason: "already-exists" });
  });

  it("matches without regard to case or surrounding space", () => {
    const existing: readonly ExistingRecord[] = [
      { id: "crm-1", fields: { Email: "A@Example.com ", Company: "Old" } }
    ];

    const plan = planWrite(
      action({
        writeMode: "create-or-update",
        matchRule: { sourceColumnId: "email", destinationField: "Email" }
      }),
      connector,
      rowsFrom([{ email: "a@example.com", company: "Acme" }]),
      existing
    );

    expect(plan.records[0]).toMatchObject({ kind: "update", existingId: "crm-1" });
  });

  it("plans only the fields that actually differ", () => {
    const existing: readonly ExistingRecord[] = [
      { id: "crm-1", fields: { Email: "a@example.com", Company: "Old" } }
    ];

    const plan = planWrite(
      action({
        writeMode: "create-or-update",
        matchRule: { sourceColumnId: "email", destinationField: "Email" }
      }),
      connector,
      rowsFrom([{ email: "a@example.com", company: "Acme" }]),
      existing
    );

    const record = plan.records[0];
    expect(record?.kind).toBe("update");
    if (record?.kind === "update") {
      expect(record.changes).toEqual([
        { destinationField: "Company", before: "Old", after: "Acme" }
      ]);
    }
  });

  it("skips a record that would change nothing", () => {
    const existing: readonly ExistingRecord[] = [
      { id: "crm-1", fields: { Email: "a@example.com", Company: "Acme" } }
    ];

    const plan = planWrite(
      action({
        writeMode: "create-or-update",
        matchRule: { sourceColumnId: "email", destinationField: "Email" }
      }),
      connector,
      rowsFrom([{ email: "a@example.com", company: "Acme" }]),
      existing
    );

    expect(plan.records[0]).toMatchObject({ kind: "skip", reason: "nothing-to-change" });
  });

  it("skips a row with nothing in the matching column rather than guessing", () => {
    const plan = planWrite(
      action({
        writeMode: "create-or-update",
        matchRule: { sourceColumnId: "company", destinationField: "Company" }
      }),
      connector,
      rowsFrom([{ email: "a@example.com", company: "" }])
    );

    expect(plan.records[0]).toMatchObject({ kind: "skip", reason: "no-match-value" });
  });
});

describe("payload", () => {
  /*
   * The enforcement of "an approved connector never receives a field that was not
   * in the preview". The payload is derived from the plan alone, so there is no
   * path through which an extra field could arrive.
   */
  it("sends only the fields the plan showed", () => {
    const plan = planWrite(
      action({ mappings: [{ sourceColumnId: "email", destinationField: "Email" }] }),
      connector,
      rowsFrom([{ email: "a@example.com", company: "Acme", seats: "5" }])
    );

    const payload = toConnectorPayload(plan);
    expect(payload).toHaveLength(1);
    expect(Object.keys(payload[0]?.fields ?? {})).toEqual(["Email"]);
  });

  it("sends nothing at all for a skipped row", () => {
    const plan = planWrite(action(), connector, rowsFrom([{ email: "", company: "Acme" }]));
    expect(toConnectorPayload(plan)).toEqual([]);
  });

  it("sends only the changed half of an update", () => {
    const existing: readonly ExistingRecord[] = [
      { id: "crm-1", fields: { Email: "a@example.com", Company: "Old" } }
    ];

    const plan = planWrite(
      action({
        writeMode: "create-or-update",
        matchRule: { sourceColumnId: "email", destinationField: "Email" }
      }),
      connector,
      rowsFrom([{ email: "a@example.com", company: "Acme" }]),
      existing
    );

    expect(toConnectorPayload(plan)).toEqual([
      { kind: "update", existingId: "crm-1", fields: { Company: "Acme" } }
    ]);
  });

  it("catches an adapter that added a field of its own", () => {
    const plan: WritePlan = planWrite(
      action(),
      connector,
      rowsFrom([{ email: "a@example.com", company: "Acme" }])
    );

    expect(payloadMatchesPlan(plan, toConnectorPayload(plan))).toBe(true);
    expect(
      payloadMatchesPlan(plan, [
        {
          kind: "create",
          existingId: null,
          fields: { Email: "a@example.com", Company: "Acme", Notes: "added later" }
        }
      ])
    ).toBe(false);
  });

  it("catches an adapter that changed a value", () => {
    const plan = planWrite(
      action(),
      connector,
      rowsFrom([{ email: "a@example.com", company: "Acme" }])
    );

    expect(
      payloadMatchesPlan(plan, [
        {
          kind: "create",
          existingId: null,
          fields: { Email: "someone.else@example.com", Company: "Acme" }
        }
      ])
    ).toBe(false);
  });
});

describe("description", () => {
  it("names the destination, the counts, and where the rows go", () => {
    const plan = planWrite(
      action(),
      connector,
      rowsFrom([
        { email: "a@example.com", company: "Acme" },
        { email: "", company: "Nope" }
      ])
    );

    const sentence = describeWritePlan(plan);
    expect(sentence).toContain("create 1 record in Example CRM");
    expect(sentence).toContain("upsert-contact");
    expect(sentence).toContain("1 row is skipped.");
    expect(sentence).toContain("reach a third-party service");
  });

  it("says plainly when a plan would change nothing", () => {
    const plan = planWrite(action(), connector, rowsFrom([{ email: "", company: "Acme" }]));
    expect(describeWritePlan(plan)).toContain("would change nothing");
  });

  it("says when the destination is local", () => {
    const plan = planWrite(
      action(),
      { ...connector, label: "Local file", dataPolicy: "local" },
      rowsFrom([{ email: "a@example.com", company: "Acme" }])
    );
    expect(describeWritePlan(plan)).toContain("local to this machine");
  });
});

describe("payload validation", () => {
  it("refuses a write mode this build does not understand", () => {
    expect(() =>
      parseConnectorActionPayload({
        connectorId: "crm",
        operation: "upsert",
        mappings: [{ sourceColumnId: "email", destinationField: "Email" }],
        writeMode: "delete-everything"
      })
    ).toThrow(IpcValidationError);
  });

  it("refuses a matching rule missing half of itself", () => {
    expect(() =>
      parseConnectorActionPayload({
        connectorId: "crm",
        operation: "upsert",
        mappings: [{ sourceColumnId: "email", destinationField: "Email" }],
        matchRule: { sourceColumnId: "email" }
      })
    ).toThrow(IpcValidationError);
  });

  it("defaults an unstated approval class to the gated one", () => {
    const draft = parseConnectorActionPayload({
      connectorId: "crm",
      operation: "upsert",
      mappings: [{ sourceColumnId: "email", destinationField: "Email" }]
    });
    expect(draft.approvalClass).toBe("external-write");
  });

  it("refuses a payload carrying a prototype-polluting key", () => {
    expect(() =>
      parseConnectorActionPayload(
        JSON.parse('{"__proto__":{"x":1},"connectorId":"crm","operation":"u","mappings":[]}')
      )
    ).toThrow(IpcValidationError);
  });
});
