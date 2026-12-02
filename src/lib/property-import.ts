// Bulk property import: request parsing and response building shared by
// POST /setup/step/9/bulk and POST /properties/bulk.
import { asObject, asArray, requireString, requireNumber, optString, optId, optBool, optStringArray } from "./http";
import { assertPositive, MAX_NAME_LENGTH, MAX_ADDRESS_LENGTH, MAX_NOTES_LENGTH } from "./validation";
import { rowError } from "./row-error";
import type {
  createSetupService,
  SetupPropertyInput,
  BulkSetupPropertyResult,
  SetupPropertyRowError,
} from "../services/setup.service";

// BUG-06: with a non-empty serviceIds the client price is ignored (each plan
// takes its catalogue price), so `price` is optional there. Otherwise required.
export function setupRowPrice(body: Record<string, unknown>): number {
  if (Array.isArray(body.serviceIds) && body.serviceIds.length > 0) return 0;
  return assertPositive(requireNumber(body.price, "price"), "price");
}

// Attaches which field failed to a parse error, so the response's errors[]
// can report a real field name instead of "unknown".
class RowFieldError extends Error {
  constructor(public readonly field: string, message: string) {
    super(message);
  }
}

function need<T>(field: string, parse: () => T): T {
  try {
    return parse();
  } catch (err) {
    throw new RowFieldError(field, err instanceof Error ? err.message : String(err));
  }
}

function parseBulkRow(body: Record<string, unknown>): SetupPropertyInput {
  return {
    customerName: need("customerName", () => requireString(body.customerName, "customerName", { maxLength: MAX_NAME_LENGTH })),
    propertyName: need("propertyName", () => optString(body.propertyName, "propertyName", { maxLength: MAX_NAME_LENGTH }) ?? null),
    // GAP-009: imported rows must carry a phone (the reminder/message channel).
    phone: need("phone", () => requireString(body.phone, "phone")),
    landline: need("landline", () => optString(body.landline, "landline") ?? null),
    email: need("email", () => optString(body.email, "email") ?? null),
    fullAddress: need("fullAddress", () => requireString(body.fullAddress, "fullAddress", { maxLength: MAX_ADDRESS_LENGTH })),
    postcode: need("postcode", () => requireString(body.postcode, "postcode", { maxLength: MAX_ADDRESS_LENGTH })),
    serviceAreaId: need("serviceAreaId", () => requireString(body.serviceAreaId, "serviceAreaId")),
    propertyType: need("propertyType", () => optString(body.propertyType, "propertyType") ?? null),
    price: need("price", () => setupRowPrice(body)),
    cleaningFrequency: need("cleaningFrequency", () => optString(body.cleaningFrequency, "cleaningFrequency") ?? null),
    paymentMethod: need("paymentMethod", () => optString(body.paymentMethod, "paymentMethod") ?? null),
    serviceId: need("serviceId", () => optId(body.serviceId, "serviceId") ?? null),
    serviceIds: need("serviceIds", () => optStringArray(body.serviceIds, "serviceIds") ?? null),
    accessNotes: need("accessNotes", () => optString(body.accessNotes, "accessNotes", { maxLength: MAX_NOTES_LENGTH }) ?? null),
    riskNotes: need("riskNotes", () => optString(body.riskNotes, "riskNotes", { maxLength: MAX_NOTES_LENGTH }) ?? null),
    roundId: need("roundId", () => requireString(body.roundId, "roundId")),
    customerId: need("customerId", () => optId(body.customerId, "customerId") ?? null),
    lastCleanedDate: need("lastCleanedDate", () => optString(body.lastCleanedDate, "lastCleanedDate") ?? null),
  };
}

export async function importProperties(
  svc: Pick<ReturnType<typeof createSetupService>, "bulkAddSetupProperties">,
  rawBody: unknown,
  opts: { strict?: boolean } = {}
): Promise<{ status: 201 | 400; result: BulkSetupPropertyResult }> {
  const body = asObject(rawBody);
  const rows = asArray<Record<string, unknown>>(body.properties, "properties");
  const idempotencyKey = optString(body.idempotencyKey, "idempotencyKey") ?? undefined;
  const allowFrequencyMismatch = optBool(body.allowFrequencyMismatch, "allowFrequencyMismatch") ?? false;

  // originalIndexes[i] = the row's position in `rows`, for inputs[i].
  const errors: SetupPropertyRowError[] = [];
  const inputs: SetupPropertyInput[] = [];
  const originalIndexes: number[] = [];
  rows.forEach((row, i) => {
    try {
      inputs.push(parseBulkRow(row));
      originalIndexes.push(i);
    } catch (err) {
      // parseBulkRow() wraps every field parser through need(), which only
      // ever throws RowFieldError — this always has a real field name.
      const e = err as RowFieldError;
      errors.push(rowError(i, e.field, e.message));
    }
  });

  const serviceResult: BulkSetupPropertyResult =
    inputs.length > 0
      ? await svc.bulkAddSetupProperties(inputs, idempotencyKey, { ...opts, allowFrequencyMismatch })
      : { created: 0, failed: 0, results: [], errors: [] };

  // Remap service-level errors (indexed into `inputs`) back to the
  // original `rows` index so every error in the response is addressable
  // against what the caller actually submitted.
  const remappedServiceErrors = serviceResult.errors.map((e) => ({
    ...e,
    row: originalIndexes[e.row],
  }));

  const result: BulkSetupPropertyResult = {
    created: serviceResult.created,
    failed: rows.length - serviceResult.created,
    results: serviceResult.results,
    errors: [...errors, ...remappedServiceErrors].sort((a, b) => a.row - b.row),
    ...(serviceResult.idempotent ? { idempotent: true } : {}),
  };

  const allRowsFailed = rows.length > 0 && result.created === 0 && !result.idempotent;
  return { status: allRowsFailed ? 400 : 201, result };
}
