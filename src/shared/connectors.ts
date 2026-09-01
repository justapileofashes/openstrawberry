/**
 * Connectors: preparing a write to something outside this machine.
 *
 * Everything else in this application reads. This is the module where a run can
 * change a system the user does not control and cannot easily undo, so the
 * design goal is not "make writing convenient" - it is to make the write
 * reviewable before it happens and impossible to widen afterwards.
 *
 *   1. **A write is planned, not performed.** `planWrite` turns rows and a
 *      mapping into a per-record diff: create this, update that field on this,
 *      skip these and here is why. The plan is what a person approves. Nothing
 *      here calls anything.
 *
 *   2. **The payload is derived from the approved plan.** `toConnectorPayload`
 *      reads the plan and nothing else, so the fields that reach a connector are
 *      exactly the fields that were on screen. "An approved connector must not
 *      receive a field that was not in the preview" is not a rule an adapter has
 *      to remember; there is no path here that could add one.
 *
 *   3. **Ambiguity is refused, not resolved.** A `create-or-update` action with
 *      no rule for recognising an existing record cannot be built. Allowing it
 *      would mean deciding, at run time and invisibly, that nothing matched -
 *      and duplicate records in somebody's CRM is the exact harm the mode
 *      exists to avoid.
 *
 *   4. **Only rows that survived validation are eligible.** A flagged row is one
 *      the extractor could not fully stand behind. It stays out of a write and is
 *      reported as skipped, so a reviewer sees the shortfall rather than
 *      discovering it in the destination.
 *
 *   5. **An external write is always gated.** `external-write` cannot be waived,
 *      matching the rule in `./workflows.js`: a standing yes to changing an
 *      outside system is not a narrow policy.
 *
 * Pure ASCII and pure functions. A write plan is built and described without a
 * network, so the diff and the refusals are checkable in a unit test.
 */

import type { CellValue, ExtractedRow, ExtractionSchema } from "./extraction.js";
import {
  isSafeObjectKey,
  requireArray,
  requireIdentifier,
  requireOneOf,
  requirePlainObject,
  requireString,
  IpcValidationError
} from "./ipc-validation.js";

/* -------------------------------------------------------------------------- */
/* Bounds                                                                      */
/* -------------------------------------------------------------------------- */

/** How many fields one action may map. */
export const MAX_FIELD_MAPPINGS = 24;

/** How many records one plan may cover. Past this it stops being reviewable. */
export const MAX_PLANNED_RECORDS = 500;

export const MAX_CONNECTOR_LABEL_LENGTH = 80;
export const MAX_OPERATION_LENGTH = 64;
export const MAX_DESTINATION_FIELD_LENGTH = 120;

/* -------------------------------------------------------------------------- */
/* Descriptors                                                                 */
/* -------------------------------------------------------------------------- */

export const CONNECTOR_CAPABILITIES = ["read", "write", "search", "enrich"] as const;
export type ConnectorCapability = (typeof CONNECTOR_CAPABILITIES)[number];

export const CREDENTIAL_SCOPES = ["none", "per-user"] as const;
export type CredentialScope = (typeof CREDENTIAL_SCOPES)[number];

/**
 * Where the data goes once it leaves.
 *
 * Carried on the descriptor rather than inferred, because it is the single fact
 * a user most needs before approving a write and the one nothing downstream can
 * work out on its own. `third-party` means the rows reach an operator who is not
 * the user and not this application.
 */
export const DATA_POLICIES = ["local", "third-party"] as const;
export type DataPolicy = (typeof DATA_POLICIES)[number];

export interface ConnectorDescriptor {
  readonly id: string;
  readonly label: string;
  readonly capabilities: readonly ConnectorCapability[];
  readonly credentialScope: CredentialScope;
  readonly dataPolicy: DataPolicy;
}

/**
 * How consequential an operation is.
 *
 * `draft-write` is the useful middle: creating something in the destination that
 * is visibly unfinished - an unsent draft, an unpublished record - is a different
 * promise from changing live data, and collapsing the two would either over-gate
 * drafts or under-gate real writes.
 */
export const CONNECTOR_APPROVAL_CLASSES = ["read", "draft-write", "external-write"] as const;
export type ConnectorApprovalClass = (typeof CONNECTOR_APPROVAL_CLASSES)[number];

/** The class that no policy may waive. See rule 5 above. */
export function requiresApprovalAlways(approvalClass: ConnectorApprovalClass): boolean {
  return approvalClass === "external-write";
}

/* -------------------------------------------------------------------------- */
/* Actions                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * What happens when a row may or may not already exist over there.
 *
 * Named for what they refuse rather than what they do: `create-only` will not
 * touch an existing record, `update-only` will not invent one.
 */
export const WRITE_MODES = ["create-only", "update-only", "create-or-update"] as const;
export type WriteMode = (typeof WRITE_MODES)[number];

/** One column of this dataset, going to one field over there. */
export interface FieldMapping {
  readonly sourceColumnId: string;
  readonly destinationField: string;
}

/**
 * How an existing record is recognised.
 *
 * Deliberately a single field pair rather than a free-form predicate. A matching
 * rule a person cannot read in one line is one they will approve without
 * checking, and this is the rule that decides whether a write updates somebody's
 * record or creates a second copy of them.
 */
export interface MatchRule {
  readonly sourceColumnId: string;
  readonly destinationField: string;
}

export interface ConnectorAction {
  readonly connectorId: string;
  readonly operation: string;
  readonly mappings: readonly FieldMapping[];
  readonly writeMode: WriteMode;
  readonly matchRule: MatchRule | null;
  readonly approvalClass: ConnectorApprovalClass;
}

export class ConnectorError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ConnectorError";
  }
}

export interface ConnectorActionDraft {
  readonly connectorId: string;
  readonly operation: string;
  readonly mappings: readonly FieldMapping[];
  readonly writeMode?: WriteMode;
  readonly matchRule?: MatchRule | null;
  readonly approvalClass?: ConnectorApprovalClass;
}

/**
 * Builds an action against the schema whose rows it will send.
 *
 * Checking the mappings against the schema here is what stops a renamed or
 * deleted column becoming a field that silently sends nothing. The alternative -
 * discovering it at write time - means finding out from the destination.
 */
/**
 * A destination field name, checked for what it is actually used as.
 *
 * Every field name here becomes an object key: `mapRow` writes one, `diffFields`
 * reads one back off the existing record, and `matchesOn` compares two. A plain
 * object answers for the names on `Object.prototype` as well as its own, so
 * without this check a field called `constructor` produces three wrong answers
 * in a row - a write that lands on an inherited name, a diff whose `before` is a
 * function, and, worst, a match: `record.fields.constructor` and
 * `reference.fields.constructor` are the same function for every pair of records
 * in existence, so `matchesOn` reports two unrelated rows as the same one and a
 * `create-or-update` writes into somebody else's record.
 *
 * The names are refused rather than escaped. A field genuinely called
 * `constructor` in a destination system is rare enough that refusing it is a
 * smaller cost than any of the above, and saying so plainly is better than
 * quietly renaming a user's field.
 */
function requireDestinationField(value: string): string {
  const field = value.trim();
  if (field.length === 0 || field.length > MAX_DESTINATION_FIELD_LENGTH) {
    throw new ConnectorError("A mapping must name a destination field.");
  }
  if (!isSafeObjectKey(field)) {
    throw new ConnectorError(
      "A destination field may not be named __proto__, constructor, or prototype."
    );
  }
  return field;
}

export function createConnectorAction(
  draft: ConnectorActionDraft,
  schema: ExtractionSchema
): ConnectorAction {
  const connectorId = requireIdentifier(draft.connectorId, "Connector id");

  const operation = draft.operation.trim();
  if (operation.length === 0 || operation.length > MAX_OPERATION_LENGTH) {
    throw new ConnectorError("An action must name an operation.");
  }

  if (draft.mappings.length === 0) {
    throw new ConnectorError("An action must map at least one field.");
  }
  if (draft.mappings.length > MAX_FIELD_MAPPINGS) {
    throw new ConnectorError(`An action may map at most ${MAX_FIELD_MAPPINGS} fields.`);
  }

  const columnIds = new Set(schema.columns.map((column) => column.id));
  const destinations = new Set<string>();
  const mappings: FieldMapping[] = [];

  for (const mapping of draft.mappings) {
    if (!columnIds.has(mapping.sourceColumnId)) {
      throw new ConnectorError("A mapping names a column that is not in this dataset.");
    }

    const destinationField = requireDestinationField(mapping.destinationField);
    // Two columns writing the same field is a silent overwrite whose winner
    // depends on iteration order.
    if (destinations.has(destinationField)) {
      throw new ConnectorError("Two mappings write the same destination field.");
    }

    destinations.add(destinationField);
    mappings.push({ sourceColumnId: mapping.sourceColumnId, destinationField });
  }

  const writeMode: WriteMode = WRITE_MODES.includes(draft.writeMode as WriteMode)
    ? (draft.writeMode as WriteMode)
    : "create-only";

  /*
   * The match rule's own destination field went unchecked entirely, which is
   * where this mattered most: it is the name `matchesOn` compares two records
   * on, so it decides which existing record an update lands in. It is rebuilt
   * here through the same validator the mappings use, rather than carried over
   * from the draft.
   */
  const draftMatchRule = draft.matchRule ?? null;
  if (draftMatchRule !== null && !columnIds.has(draftMatchRule.sourceColumnId)) {
    throw new ConnectorError("The matching rule names a column that is not in this dataset.");
  }

  const matchRule: MatchRule | null =
    draftMatchRule === null
      ? null
      : {
          sourceColumnId: draftMatchRule.sourceColumnId,
          destinationField: requireDestinationField(draftMatchRule.destinationField)
        };

  /*
   * The refusal that matters most in this file. Without a rule for recognising
   * an existing record, both of these modes have to decide "nothing matched" on
   * every row - which turns update-only into a silent no-op and create-or-update
   * into an unannounced duplicate-record generator.
   */
  if (matchRule === null && writeMode !== "create-only") {
    throw new ConnectorError(
      "A mode that can update an existing record must say how to recognise one."
    );
  }

  const approvalClass: ConnectorApprovalClass = CONNECTOR_APPROVAL_CLASSES.includes(
    draft.approvalClass as ConnectorApprovalClass
  )
    ? (draft.approvalClass as ConnectorApprovalClass)
    : "external-write";

  return { connectorId, operation, mappings, writeMode, matchRule, approvalClass };
}

/* -------------------------------------------------------------------------- */
/* The plan                                                                    */
/* -------------------------------------------------------------------------- */

export const SKIP_REASONS = [
  "row-not-accepted",
  "already-exists",
  "no-match",
  "no-match-value",
  "nothing-to-change",
  "over-record-limit"
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

export interface FieldChange {
  readonly destinationField: string;
  readonly before: CellValue;
  readonly after: CellValue;
}

/**
 * What would happen to one row.
 *
 * A discriminated union so a renderer cannot show an update without the changes
 * or a skip without a reason: every shape carries exactly what its case needs.
 */
export type RecordPlan =
  | {
      readonly kind: "create";
      readonly rowId: string;
      readonly fields: Readonly<Record<string, CellValue>>;
    }
  | {
      readonly kind: "update";
      readonly rowId: string;
      readonly existingId: string;
      readonly changes: readonly FieldChange[];
    }
  | { readonly kind: "skip"; readonly rowId: string; readonly reason: SkipReason };

export interface WritePlanSummary {
  readonly creates: number;
  readonly updates: number;
  readonly skips: number;
  readonly fieldsTouched: number;
  readonly truncated: boolean;
}

export interface WritePlan {
  readonly action: ConnectorAction;
  readonly connector: ConnectorDescriptor;
  readonly records: readonly RecordPlan[];
  readonly summary: WritePlanSummary;
}

/** A record already in the destination, as matching needs it. */
export interface ExistingRecord {
  readonly id: string;
  readonly fields: Readonly<Record<string, CellValue>>;
}

function matchKey(value: CellValue): string | null {
  if (value === null || value === undefined) return null;
  const key = String(value).trim().toLowerCase();
  return key.length === 0 ? null : key;
}

/**
 * Builds the diff a person approves.
 *
 * `existing` is what a prior connector read returned. An empty list is a
 * legitimate answer meaning "nothing over there matched", and it is treated as
 * exactly that rather than as permission to create in `update-only`.
 */
export function planWrite(
  action: ConnectorAction,
  connector: ConnectorDescriptor,
  rows: readonly ExtractedRow[],
  existing: readonly ExistingRecord[] = []
): WritePlan {
  const records: RecordPlan[] = [];

  const byKey = new Map<string, ExistingRecord>();
  if (action.matchRule !== null) {
    for (const record of existing) {
      const key = matchKey(record.fields[action.matchRule.destinationField] ?? null);
      if (key !== null && !byKey.has(key)) byKey.set(key, record);
    }
  }

  let truncated = false;

  for (const row of rows) {
    if (records.length >= MAX_PLANNED_RECORDS) {
      truncated = true;
      break;
    }

    // Only a row that survived validation is eligible. See rule 4.
    if (row.state !== "accepted") {
      records.push({ kind: "skip", rowId: row.rowId, reason: "row-not-accepted" });
      continue;
    }

    const fields = mapRow(action, row);

    if (action.matchRule === null) {
      records.push({ kind: "create", rowId: row.rowId, fields });
      continue;
    }

    const key = matchKey(row.values[action.matchRule.sourceColumnId] ?? null);
    if (key === null) {
      // A row with nothing in the matching column cannot be judged either way,
      // so it is skipped rather than guessed at.
      records.push({ kind: "skip", rowId: row.rowId, reason: "no-match-value" });
      continue;
    }

    const match = byKey.get(key) ?? null;

    if (match === null) {
      if (action.writeMode === "update-only") {
        records.push({ kind: "skip", rowId: row.rowId, reason: "no-match" });
        continue;
      }
      records.push({ kind: "create", rowId: row.rowId, fields });
      continue;
    }

    if (action.writeMode === "create-only") {
      records.push({ kind: "skip", rowId: row.rowId, reason: "already-exists" });
      continue;
    }

    const changes = diffFields(fields, match.fields);
    if (changes.length === 0) {
      records.push({ kind: "skip", rowId: row.rowId, reason: "nothing-to-change" });
      continue;
    }

    records.push({ kind: "update", rowId: row.rowId, existingId: match.id, changes });
  }

  return { action, connector, records, summary: summariseWritePlan(records, truncated) };
}

function mapRow(action: ConnectorAction, row: ExtractedRow): Record<string, CellValue> {
  const fields: Record<string, CellValue> = {};
  for (const mapping of action.mappings) {
    fields[mapping.destinationField] = row.values[mapping.sourceColumnId] ?? null;
  }
  return fields;
}

/**
 * The fields that would actually change.
 *
 * A value equal to what is already there is not a change, and sending it anyway
 * would make every run look like it modified every record - which is how an
 * audit log in the destination stops being useful.
 */
function diffFields(
  next: Readonly<Record<string, CellValue>>,
  current: Readonly<Record<string, CellValue>>
): readonly FieldChange[] {
  const changes: FieldChange[] = [];

  for (const [destinationField, after] of Object.entries(next)) {
    const before = current[destinationField] ?? null;
    if (before === after) continue;
    changes.push({ destinationField, before, after });
  }

  return changes;
}

export function summariseWritePlan(
  records: readonly RecordPlan[],
  truncated = false
): WritePlanSummary {
  let creates = 0;
  let updates = 0;
  let skips = 0;
  let fieldsTouched = 0;

  for (const record of records) {
    if (record.kind === "create") {
      creates += 1;
      fieldsTouched += Object.keys(record.fields).length;
    }
    if (record.kind === "update") {
      updates += 1;
      fieldsTouched += record.changes.length;
    }
    if (record.kind === "skip") skips += 1;
  }

  return { creates, updates, skips, fieldsTouched, truncated };
}

/* -------------------------------------------------------------------------- */
/* The payload                                                                 */
/* -------------------------------------------------------------------------- */

/** One record as it would be sent, derived only from the approved plan. */
export interface ConnectorPayloadRecord {
  readonly kind: "create" | "update";
  readonly existingId: string | null;
  readonly fields: Readonly<Record<string, CellValue>>;
}

/**
 * The exact bytes of intent, reconstructed from the plan and nothing else.
 *
 * This function is the enforcement of rule 2. It never sees the rows, the
 * schema, or anything a model returned - only the plan a person looked at - so a
 * field that was not in the preview has no route into the result. Skips produce
 * nothing, which is what makes "skipped" mean the destination is untouched.
 */
export function toConnectorPayload(plan: WritePlan): readonly ConnectorPayloadRecord[] {
  const payload: ConnectorPayloadRecord[] = [];

  for (const record of plan.records) {
    if (record.kind === "create") {
      payload.push({ kind: "create", existingId: null, fields: record.fields });
      continue;
    }

    if (record.kind === "update") {
      const fields: Record<string, CellValue> = {};
      // Only the fields that were shown as changing. An update does not carry
      // the untouched half of the record back over the wire.
      for (const change of record.changes) fields[change.destinationField] = change.after;
      payload.push({ kind: "update", existingId: record.existingId, fields });
    }
  }

  return payload;
}

/**
 * Whether a payload could have come from this plan.
 *
 * A belt-and-braces check for an adapter that builds its own request: it fails
 * on any field the plan did not contain. Cheap, and it turns "the adapter must
 * not add fields" from a comment into an assertion a test can make.
 */
export function payloadMatchesPlan(
  plan: WritePlan,
  payload: readonly ConnectorPayloadRecord[]
): boolean {
  const allowed = new Set(plan.action.mappings.map((mapping) => mapping.destinationField));
  const expected = toConnectorPayload(plan);

  if (payload.length !== expected.length) return false;

  return payload.every((record, index) => {
    const reference = expected[index];
    if (reference === undefined) return false;
    if (record.kind !== reference.kind) return false;
    if (record.existingId !== reference.existingId) return false;

    const keys = Object.keys(record.fields);
    if (keys.some((key) => !allowed.has(key))) return false;
    if (keys.length !== Object.keys(reference.fields).length) return false;

    return keys.every((key) => record.fields[key] === reference.fields[key]);
  });
}

/* -------------------------------------------------------------------------- */
/* Description                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * The write in words, for the approval that precedes it.
 *
 * Names the destination and the data policy first. Whether rows are about to
 * reach a third party is the fact a person most needs and the one a count of
 * records does not convey.
 */
export function describeWritePlan(plan: WritePlan): string {
  const { summary, connector, action } = plan;

  const parts: string[] = [];
  if (summary.creates > 0) {
    parts.push(`create ${summary.creates} record${summary.creates === 1 ? "" : "s"}`);
  }
  if (summary.updates > 0) {
    parts.push(`update ${summary.updates} record${summary.updates === 1 ? "" : "s"}`);
  }

  const intent =
    parts.length === 0
      ? `This would change nothing in ${connector.label}`
      : `This would ${parts.join(" and ")} in ${connector.label}`;

  const sentences = [
    `${intent}, touching ${summary.fieldsTouched} field${summary.fieldsTouched === 1 ? "" : "s"} through ${action.operation}.`
  ];

  if (summary.skips > 0) {
    sentences.push(`${summary.skips} row${summary.skips === 1 ? " is" : "s are"} skipped.`);
  }

  sentences.push(
    connector.dataPolicy === "third-party"
      ? "These rows leave this machine and reach a third-party service."
      : "This destination is local to this machine."
  );

  if (summary.truncated) sentences.push("Stopped at the record limit.");
  return sentences.join(" ");
}

/* -------------------------------------------------------------------------- */
/* Payload validation                                                          */
/* -------------------------------------------------------------------------- */

export function parseConnectorActionPayload(raw: unknown): ConnectorActionDraft {
  const root = requirePlainObject(raw, "Connector action");

  const rawMappings = requireArray(root["mappings"], "Field mappings", MAX_FIELD_MAPPINGS);
  const mappings = rawMappings.map((entry) => {
    const mapping = requirePlainObject(entry, "Field mapping");
    return {
      sourceColumnId: requireIdentifier(mapping["sourceColumnId"], "Mapping column"),
      destinationField: requireString(
        mapping["destinationField"],
        "Destination field",
        MAX_DESTINATION_FIELD_LENGTH
      )
    };
  });

  return {
    connectorId: requireIdentifier(root["connectorId"], "Connector id"),
    operation: requireString(root["operation"], "Connector operation", MAX_OPERATION_LENGTH),
    mappings,
    writeMode:
      root["writeMode"] === undefined
        ? "create-only"
        : requireOneOf(root["writeMode"], WRITE_MODES, "Write mode"),
    matchRule: parseMatchRulePayload(root["matchRule"]),
    approvalClass:
      root["approvalClass"] === undefined
        ? "external-write"
        : requireOneOf(root["approvalClass"], CONNECTOR_APPROVAL_CLASSES, "Approval class")
  };
}

function parseMatchRulePayload(raw: unknown): MatchRule | null {
  if (raw === undefined || raw === null) return null;
  const rule = requirePlainObject(raw, "Matching rule");

  const sourceColumnId = rule["sourceColumnId"];
  const destinationField = rule["destinationField"];
  if (sourceColumnId === undefined || destinationField === undefined) {
    throw new IpcValidationError("Matching rule must name a column and a field.");
  }

  return {
    sourceColumnId: requireIdentifier(sourceColumnId, "Matching column"),
    destinationField: requireString(
      destinationField,
      "Matching field",
      MAX_DESTINATION_FIELD_LENGTH
    )
  };
}
