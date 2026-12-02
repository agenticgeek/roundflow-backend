import { Request, Router } from "express";
import { requireAuth } from "../middleware/requireAuth";
import { requireTenantAccess } from "../middleware/requireTenantAccess";
import { requireBusinessAccess } from "../middleware/requireRole";
import { queueGhlEvent } from "../integrations/ghl/sync";
import { AppError } from "../lib/app-error";
import { adminIdempotency } from "../lib/idempotency";
import {
  asObject,
  h,
  requireString,
  requireNumber,
  optString,
  optReqString,
  optReqNumber,
  optId,
  optBool,
  parsePageParams,
} from "../lib/http";
import {
  assertPositive,
  optPaymentMethod,
  optPropertyType,
  optPropertyGroup,
  optIsoDate,
  optEmail,
  MAX_NAME_LENGTH,
  MAX_ADDRESS_LENGTH,
  MAX_NOTES_LENGTH,
} from "../lib/validation";
import { createInvoiceService } from "../services/invoice.service";
import { createReportsService } from "../services/reports.service";
import {
  createCustomerService,
  CustomerCreateInput,
  CustomerUpdateInput,
  PropertyAddInput,
} from "../services/customer.service";
import { customerLabel } from "../lib/activity-labels";
import { createDirectDebitService } from "../services/direct-debit.service";

export const customersRouter = Router();
customersRouter.use(requireAuth);
customersRouter.use(requireTenantAccess);
// Authorization: reads allowed for any known role; mutations require ADMIN/MANAGER.
customersRouter.use(requireBusinessAccess());

const svc = (req: Request) => {
  if (!req.tenantPrisma) throw new AppError(500, "Tenant client not initialised");
  return createCustomerService(req.tenantPrisma);
};

// Thin routes: validate → call service → respond. No DB access here.
// Returns the Supabase user ID of the acting caller (the profileId seam).

// Property + first plan fields (POST /customers/:id/properties and the optional
// `property` object of POST /customers).
function parsePropertyAdd(raw: unknown, field = ""): PropertyAddInput {
  const body = asObject(raw);
  const price = requireNumber(body.price, `${field}price`);
  assertPositive(price, `${field}price`, 9999.99);
  return {
    addressLine: requireString(body.addressLine, `${field}addressLine`, { maxLength: MAX_ADDRESS_LENGTH }).trim(),
    postcode: requireString(body.postcode, `${field}postcode`, { maxLength: MAX_ADDRESS_LENGTH }).trim(),
    propertyName: optString(body.propertyName, "propertyName", { maxLength: MAX_NAME_LENGTH }),
    propertyType: optPropertyType(body.propertyType),
    serviceAreaId: requireString(body.serviceAreaId, `${field}serviceAreaId`),
    serviceId: optId(body.serviceId, "serviceId"),
    price,
    cleanMethod: optString(body.cleanMethod, "cleanMethod"),
    paymentMethod: optPaymentMethod(body.paymentMethod),
    nextDueDate: optIsoDate(body.nextDueDate, "nextDueDate"),
    lastCleanedDate: optIsoDate(body.lastCleanedDate, "lastCleanedDate"),
    accessNotes: optString(body.accessNotes, "accessNotes", { maxLength: MAX_NOTES_LENGTH }),
    riskNotes: optString(body.riskNotes, "riskNotes", { maxLength: MAX_NOTES_LENGTH }),
    roundId: optId(body.roundId, "roundId"),
  };
}

// ==========================================================================
// POST /customers — create a customer. Optional `property` (same fields as
// POST /customers/:id/properties) creates the first property + plan in the
// same transaction; the response then also carries propertyId / servicePlanId / assigned.
// ==========================================================================
customersRouter.post(
  "/",
  adminIdempotency(), // BE-17: optional Idempotency-Key
  h(async (req, res) => {
    const body = asObject(req.body);
    const input: CustomerCreateInput = {
      name: requireString(body.name, "name", { maxLength: MAX_NAME_LENGTH }),
      phone: optString(body.phone, "phone"),
      email: optEmail(body.email, "email"),
      paymentMethod: optPaymentMethod(body.paymentMethod),
      property: body.property === undefined || body.property === null ? undefined : parsePropertyAdd(body.property, "property."),
    };
    const { customer, property } = await svc(req).createCustomerWithProperty(input);
    queueGhlEvent(req.tenantPrisma!, "customer.synced", customer.id).catch(console.error);
    res.status(201).json(property ? { ...customer, ...property } : customer);
  })
);

// ==========================================================================
// GET /customers — list + summary KPIs (Screen 14)
// ==========================================================================
customersRouter.get(
  "/",
  h(async (req, res) => {
    const VALID_STATUSES = ["ACTIVE", "PAUSED", "CANCELLED", "HOLD"];
    const rawStatus = req.query.status;
    if (rawStatus !== undefined) {
      if (typeof rawStatus !== "string") {
        throw new AppError(400, "status must be a single query parameter");
      }
      if (!VALID_STATUSES.includes(rawStatus)) {
        throw new AppError(400, `status must be one of: ${VALID_STATUSES.join(", ")}`);
      }
    }
    const { page, pageSize } = parsePageParams(req.query as Record<string, unknown>, {
      defaultPageSize: 50,
      maxPageSize: 100,
    });
    res.json(
      await svc(req).getCustomers(
        {
          search: (() => {
            const s = typeof req.query.search === "string" ? req.query.search : undefined;
            if (s !== undefined && s.includes("\0")) throw new AppError(400, "search must not contain null bytes");
            return s;
          })(),
          roundId: typeof req.query.roundId === "string" ? req.query.roundId : undefined,
          status: rawStatus as string | undefined,
          propertyGroup: optPropertyGroup(req.query.propertyGroup),
          page,
          pageSize,
        },
        req.profile!.role
      )
    );
  })
);

// ==========================================================================
// GET /customers/search?q= — customer picker (GAP-010), top 10
// Registered before /:id so "search" isn't read as a customer id.
// ==========================================================================
customersRouter.get(
  "/search",
  h(async (req, res) => {
    const q = req.query.q;
    if (typeof q !== "string" || q.trim() === "") {
      throw new AppError(400, '"q" is required and must be a non-empty string.');
    }
    if (q.includes("\0")) throw new AppError(400, "q must not contain null bytes");
    if (q.length > MAX_NAME_LENGTH) throw new AppError(400, `"q" must not exceed ${MAX_NAME_LENGTH} characters.`);
    res.json(await svc(req).searchCustomers(q));
  })
);

// ==========================================================================
// GET /customers/:id — full Customer Detail aggregate (Screen 15, all 6 tabs)
// ==========================================================================
customersRouter.get(
  "/:id",
  h(async (req, res) => {
    res.json(await svc(req).getCustomerDetail(req.params.id, req.profile!.role));
  })
);

// ==========================================================================
// PATCH /customers/:id — M19 Edit Customer Record (Customer + Property + Plan)
// ==========================================================================
customersRouter.patch(
  "/:id",
  h(async (req, res) => {
    const body = asObject(req.body);
    const price = optReqNumber(body.price, "price");
    if (price !== undefined) assertPositive(price, "price", 9999.99);

    const input: CustomerUpdateInput = {
      // Customer (name is required-non-null → optReqString rejects null/blank)
      name: optReqString(body.name, "name", { maxLength: MAX_NAME_LENGTH }),
      phone: optString(body.phone, "phone"),
      landline: optString(body.landline, "landline"),
      email: optEmail(body.email, "email"),
      messagesOptOut: optBool(body.messagesOptOut, "messagesOptOut"),
      // Property
      addressLine: optReqString(body.addressLine, "addressLine", { maxLength: MAX_ADDRESS_LENGTH }),
      postcode: optReqString(body.postcode, "postcode", { maxLength: MAX_ADDRESS_LENGTH }),
      propertyType: optPropertyType(body.propertyType),
      accessNotes: optString(body.accessNotes, "accessNotes", { maxLength: MAX_NOTES_LENGTH }),
      riskNotes: optString(body.riskNotes, "riskNotes", { maxLength: MAX_NOTES_LENGTH }),
      roundId: optId(body.roundId, "roundId"), // null = unassign (OQ-CP4)
      // ServicePlan (Assigned Technician is deferred to M3 — per-Visit)
      price,
      cleanMethod: optString(body.cleanMethod, "cleanMethod"),
      paymentMethod: optPaymentMethod(body.paymentMethod),
    };
    const result = await svc(req).updateCustomer(req.params.id, input);
    queueGhlEvent(req.tenantPrisma!, "customer.synced", req.params.id).catch(console.error);
    res.json(result);
  })
);

// ==========================================================================
// GET /customers/:id/visits — paginated visit history, every status
// (CANCELLED included, with cancelReason)
// ==========================================================================
customersRouter.get(
  "/:id/visits",
  h(async (req, res) => {
    const { page, pageSize } = parsePageParams(req.query as Record<string, unknown>, {
      defaultPageSize: 50,
      maxPageSize: 100,
    });
    res.json(await svc(req).getVisitHistory(req.params.id, page, pageSize));
  })
);

// ==========================================================================
// PATCH /customers/:id/bad-debt — { flag, reason? } (GAP-022)
// There is no reason column; the reason goes to the activity log.
// ==========================================================================
customersRouter.patch(
  "/:id/bad-debt",
  h(async (req, res) => {
    const body = asObject(req.body);
    const flag = optBool(body.flag, "flag");
    if (flag === undefined) throw new AppError(400, '"flag" is required and must be a boolean.');
    const reason = optString(body.reason, "reason", { maxLength: MAX_NOTES_LENGTH });
    const result = await svc(req).setBadDebt(req.params.id, flag);
    void createReportsService(req.tenantPrisma!)
      .logActivity(
        flag ? "CUSTOMER_BAD_DEBT_FLAGGED" : "CUSTOMER_BAD_DEBT_CLEARED",
        `Customer ${await customerLabel(req.tenantPrisma!, req.params.id)} ${flag ? "flagged as" : "cleared of"} bad debt${reason ? `: ${reason}` : ""}`,
        req.profile?.id,
        req.profile?.role ?? undefined
      )
      .catch(console.error);
    res.json(result);
  })
);

// ==========================================================================
// DELETE /customers/:id — soft-delete customer (CANCELLED + cascades)
// ==========================================================================
customersRouter.delete(
  "/:id",
  h(async (req, res) => {
    await svc(req).deleteCustomer(req.params.id);
    res.status(204).send();
  })
);

// ==========================================================================
// POST /customers/:id/properties — add a property to an existing customer
// ==========================================================================
customersRouter.post(
  "/:id/properties",
  h(async (req, res) => {
    const input: PropertyAddInput = parsePropertyAdd(req.body);
    res.status(201).json(await svc(req).addPropertyToCustomer(req.params.id, input));
  })
);

// GET /customers/:id/invoices
customersRouter.get(
  "/:id/invoices",
  h(async (req, res) => {
    const invoices = await createInvoiceService(req.tenantPrisma!).listCustomerInvoices(req.params.id);
    return res.json(invoices);
  })
);

// Direct Debit (GoCardless). GET is readable by any role; link/send are mutations (ADMIN/MANAGER via the router guard).
const dd = (req: Request) => {
  if (!req.tenantPrisma) throw new AppError(500, "Tenant client not initialised");
  return createDirectDebitService(req.tenantPrisma, { id: req.profile?.id, role: req.profile?.role });
};

// GET /customers/:id/direct-debit — mandate status and the current setup link (if one is still valid)
customersRouter.get(
  "/:id/direct-debit",
  h(async (req, res) => {
    res.json(await dd(req).status(req.params.id));
  })
);

// POST /customers/:id/direct-debit/link — the setup link to copy (made if there is no valid one); sends nothing
customersRouter.post(
  "/:id/direct-debit/link",
  h(async (req, res) => {
    res.json(await dd(req).link(req.params.id));
  })
);

// POST /customers/:id/direct-debit/send { channel? } — send the setup link (channel omitted = best available)
customersRouter.post(
  "/:id/direct-debit/send",
  h(async (req, res) => {
    const body = asObject(req.body ?? {});
    const channel = optString(body.channel, "channel");
    res.json(await dd(req).sendLink(req.params.id, { channel: channel && channel.toUpperCase() !== "AUTO" ? channel : undefined }));
  })
);
