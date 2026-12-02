import { InvoiceStatus, MessageChannel, PaymentMethod, PaymentStatus, Prisma, VisitStatus } from "../generated/tenant-client";
import type { BusinessSettings } from "../generated/tenant-client";
import type { TenantPrismaClient } from "../lib/tenant-prisma-manager";
import { AppError } from "../lib/app-error";
import { startOfUtcDay } from "../lib/schedule";
import { round2, vatOn, vatRateOf } from "../lib/vat";
import { queueGhlEvent } from "../integrations/ghl/sync";
import { getCachedBusinessSettings } from "./settings.service";
import { createMessageService } from "./message.service";
import { invoicePaymentInfo, type InvoicePayBank } from "./invoice-payment-info";
import { releaseHoldIfSettled } from "./payment-hold";
import { notifyInvoicePaid } from "./notify";
import { MANUALLY_SETTLEABLE } from "./payment-state";
import { FALLBACK_BODIES, TEMPLATE_NAMES, invoiceTemplateVars, loadTemplate, renderTemplate } from "./message-templates";
import { renderHtmlToPdf, invoiceHtml } from "../integrations/pdf/render";
import type { TenantDb } from "./visit-assignment";
import { STOP_ORDER } from "./stops";

// ---------------------------------------------------------------------------
// M6 — Invoicing (BE-M6-04).
// ---------------------------------------------------------------------------

// ---- output types -----------------------------------------------------------

export interface InvoiceLineItem {
  description: string;
  technicianName: string | null;
  /** Net (before VAT). */
  amount: number;
  /** The service's visit and its day (YYYY-MM-DD); null for a line with no visit. */
  visitId: string | null;
  date: string | null;
}

export interface InvoicePreview {
  invoiceNumber: string;
  invoiceDate: string;       // YYYY-MM-DD
  visitDate: string;         // YYYY-MM-DD
  dueDate: string | null;    // YYYY-MM-DD
  paymentMethod: string | null;
  customer: {
    name: string;
    addressLine: string;
    postcode: string | null;
    email: string | null;
    phone: string | null;
  };
  lineItems: InvoiceLineItem[];
  subtotal: number;
  vatAmount: number;
  total: number;
  amount: number;            // alias of total for convenience
  currency: string;          // business currency symbol, e.g. "£" / "€"
  business: InvoiceBusiness;
  /** GHL-10: what the customer quotes when paying (the invoice number). */
  paymentReference: string;
}

// GHL-10: the supplier block printed on the invoice (PDF and, later, email).
export interface InvoiceBusiness {
  name: string | null;
  email: string | null;
  phone: string | null;
  address: { line1: string | null; line2: string | null; town: string | null; postcode: string | null } | null;
  vatNumber: string | null;
  companyNumber: string | null;
  bank: { accountName: string; bankName: string | null; sortCode: string; accountNumber: string } | null;
  /** "Payment due within N days" unless the tenant set free-text paymentTerms. */
  paymentTerms: string;
  invoiceFooter: string | null;
}

// Full data needed to render a saved invoice (PDF). Same shape as the preview
// plus the persisted status and the business currency symbol.
export type InvoiceRenderData = InvoicePreview & { status: string; currency: string };

// ---- Prisma include ---------------------------------------------------------

const visitInvoiceInclude = {
  property: {
    select: {
      addressLine: true,
      postcode: true,
      customer: {
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          paymentMethod: true,
          holdNextClean: true,
        },
      },
    },
  },
  round: { select: { name: true, defaultService: { select: { name: true } } } },
  technician: { select: { name: true } },
  service: { select: { name: true } },
  servicePlan: { select: { service: { select: { name: true } } } },
  invoice: { select: { id: true } },
  invoiceLine: { select: { id: true } },
  payment: { select: { status: true, paidAt: true, method: true } },
} satisfies Prisma.VisitInclude;

type InvoiceVisit = Prisma.VisitGetPayload<{ include: typeof visitInvoiceInclude }>;

const invoiceListInclude = {
  customer: { select: { id: true, name: true, paymentMethod: true } },
  visit: { select: { paymentMethod: true, collectedVia: true, payment: { select: { method: true } } } },
} satisfies Prisma.InvoiceInclude;

type InvoiceListRow = Prisma.InvoiceGetPayload<{ include: typeof invoiceListInclude }>;

// ---- helpers ----------------------------------------------------------------

const DAY_MS = 86_400_000;
const DEFAULT_LINE_DESCRIPTION = "Window cleaning";

function toDateStr(date: Date): string {
  return date.toISOString().slice(0, 10);
}

// VAT added on top of a net amount (creating an invoice from a visit price)
// lives in ../lib/vat.ts (shared with visit completion, A3).

// VAT contained in a saved gross total (rendering an existing invoice).
function vatWithin(total: number, settings: BusinessSettings | null): number {
  return settings?.vatInInvoices ? round2(total - total / (1 + vatRateOf(settings) / 100)) : 0;
}

const clean = (v: string | null | undefined): string | null => (v && v.trim() !== "" ? v.trim() : null);

/** BusinessSettings.bankDetails is Json ({ accountName, bankName?, accountNumber, sortCode }); anything else prints nothing. */
function bankOf(raw: unknown): InvoiceBusiness["bank"] {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
  const accountName = str(b.accountName);
  const accountNumber = str(b.accountNumber);
  const sortCode = str(b.sortCode);
  if (!accountName || !accountNumber || !sortCode) return null;
  return { accountName, bankName: str(b.bankName), sortCode, accountNumber };
}

export function invoiceBusiness(settings: BusinessSettings | null): InvoiceBusiness {
  const address = {
    line1: clean(settings?.addressLine1),
    line2: clean(settings?.addressLine2),
    town: clean(settings?.town),
    postcode: clean(settings?.postcode),
  };
  return {
    name: settings?.businessName ?? null,
    email: settings?.email ?? null,
    phone: clean(settings?.phone),
    address: Object.values(address).some(Boolean) ? address : null,
    // Wave 2B-1: the supplier VAT number prints only when the business is VAT registered AND a number is stored.
    vatNumber: settings?.vatRegistered ? clean(settings?.vatRegistration) : null,
    companyNumber: clean(settings?.companyNumber),
    bank: bankOf(settings?.bankDetails),
    paymentTerms: clean(settings?.paymentTerms) ?? `Payment due within ${settings?.invoiceDueDays ?? 7} days`,
    invoiceFooter: clean(settings?.invoiceFooter),
  };
}

// GAP-032: due date defaults to the issue date + BusinessSettings.invoiceDueDays.
function defaultDueDate(settings: BusinessSettings | null, now: Date = new Date()): Date {
  return new Date(startOfUtcDay(now).getTime() + (settings?.invoiceDueDays ?? 7) * DAY_MS);
}

// GAP-032: visit service → the plan's service → the round's default service →
// "Window cleaning".
function lineDescription(visit: Pick<InvoiceVisit, "service" | "servicePlan" | "round" | "date">): string {
  const serviceName =
    visit.service?.name ??
    visit.servicePlan?.service?.name ??
    visit.round?.defaultService?.name ??
    DEFAULT_LINE_DESCRIPTION;
  const roundPart = visit.round ? ` — ${visit.round.name}` : "";
  return `${serviceName}${roundPart} — ${toDateStr(visit.date)}`;
}

// A visit already billed: it anchors an invoice, or it is a line on one.
const isInvoiced = (v: { invoice: unknown; invoiceLine?: unknown }) => !!v.invoice || !!v.invoiceLine;

// One line per service: VAT on the line, gross = net + VAT (the same sum completion charged).
function lineFor(visit: InvoiceVisit, settings: BusinessSettings | null) {
  const net = visit.price.toNumber();
  const vat = vatOn(net, settings);
  return { visit, description: lineDescription(visit), net, vat, gross: round2(net + vat) };
}
type DraftLine = ReturnType<typeof lineFor>;

const lineItemOf = (l: DraftLine): InvoiceLineItem => ({
  description: l.description,
  technicianName: l.visit.technician?.name ?? null,
  amount: l.net,
  visitId: l.visit.id,
  date: toDateStr(l.visit.date),
});

// Stored lines (newest invoices), else the one line implied by the invoice's visit (invoices made before lines).
const savedLinesInclude = {
  orderBy: { sortOrder: "asc" },
  include: { visit: { select: { date: true, technician: { select: { name: true } } } } },
} satisfies Prisma.Invoice$linesArgs;
type SavedLine = Prisma.InvoiceLineGetPayload<{ include: typeof savedLinesInclude.include }>;

function savedLineItems(
  invoice: { amount: Prisma.Decimal; lines?: SavedLine[] },
  visit: InvoiceVisit | null,
  settings: BusinessSettings | null,
): { lineItems: InvoiceLineItem[]; subtotal: number; vatAmount: number } {
  const lines = invoice.lines ?? [];
  if (lines.length) {
    return {
      lineItems: lines.map((l) => ({
        description: l.description,
        technicianName: l.visit?.technician?.name ?? null,
        amount: l.netAmount.toNumber(),
        visitId: l.visitId,
        date: l.visit ? toDateStr(l.visit.date) : null,
      })),
      subtotal: round2(lines.reduce((sum, l) => sum + l.netAmount.toNumber(), 0)),
      vatAmount: round2(lines.reduce((sum, l) => sum + l.vatAmount.toNumber(), 0)),
    };
  }
  const total = invoice.amount.toNumber();
  const vatAmount = vatWithin(total, settings);
  const subtotal = round2(total - vatAmount);
  return {
    lineItems: visit
      ? [{ description: lineDescription(visit), technicianName: visit.technician?.name ?? null, amount: subtotal, visitId: visit.id, date: toDateStr(visit.date) }]
      : [],
    subtotal,
    vatAmount,
  };
}

// Highest numeric suffix for the year + 1. (Counting rows would re-issue a
// number after a deletion, and lexicographic order breaks past 999.)
async function nextInvoiceNumber(db: TenantDb, now: Date = new Date()): Promise<string> {
  const prefix = `INV-${now.getFullYear()}-`;
  const rows = await db.invoice.findMany({
    where: { invoiceNumber: { startsWith: prefix } },
    select: { invoiceNumber: true },
  });
  const max = rows.reduce((m, r) => Math.max(m, Number(r.invoiceNumber.slice(prefix.length)) || 0), 0);
  return `${prefix}${String(max + 1).padStart(3, "0")}`;
}

// B5: invoice numbers must stay sequential under concurrency (two bulk runs,
// or a bulk run racing a single create). Each number is allocated inside a
// transaction holding a transaction-scoped Postgres advisory lock, keyed per
// tenant schema, so allocations serialise and the lock is released on
// commit/rollback. Chosen over SELECT … FOR UPDATE because there is no counter
// row to lock (numbers derive from existing invoices) and no schema change is
// needed; the unique index on invoiceNumber stays as the backstop.
async function lockInvoiceNumbering(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(current_schema() || ':invoice-number'))`;
}

// How this invoice is paid: the recorded payment, else what the technician chose on site (e.g. card, which records no
// payment), else the visit's planned method, else the customer's usual one.
function invoicePaymentMethod(inv: {
  customer: { paymentMethod: PaymentMethod | null };
  visit?: { paymentMethod: PaymentMethod | null; collectedVia?: PaymentMethod | null; payment?: { method: PaymentMethod } | null } | null;
}): PaymentMethod | null {
  return inv.visit?.payment?.method ?? inv.visit?.collectedVia ?? inv.visit?.paymentMethod ?? inv.customer.paymentMethod ?? null;
}

// ---- contract ---------------------------------------------------------------

export interface CreateInvoiceInput {
  visitId: string;
  notes?: string | null;
  dueDate?: string | null; // YYYY-MM-DD
  sendEmail: boolean;
}

/** OVERDUE is a derived filter: SENT with a due date before today. */
export type InvoiceStatusFilter = InvoiceStatus | "OVERDUE";

export interface InvoiceListFilters {
  status?: InvoiceStatusFilter;
  from?: Date;
  to?: Date;          // inclusive day
  customerId?: string;
  q?: string;         // invoice number or customer name
}

export type ManualPaymentMethod = "BACS" | "CHEQUE" | "CASH";
export const MANUAL_PAYMENT_METHODS: ManualPaymentMethod[] = ["BACS", "CHEQUE", "CASH"];

export interface MarkPaidInput {
  method: ManualPaymentMethod;
  reference?: string | null;
  paidAt?: Date | null;
  amount?: number;
}

export type BulkSkipReason = "ALREADY_INVOICED" | "NOT_COMPLETED" | "ON_HOLD";

export function invoiceWhere(f: InvoiceListFilters, now: Date = new Date()): Prisma.InvoiceWhereInput {
  const where: Prisma.InvoiceWhereInput = {};
  if (f.status === "OVERDUE") {
    where.status = InvoiceStatus.SENT;
    where.dueDate = { lt: startOfUtcDay(now) };
  } else if (f.status) {
    where.status = f.status;
  }
  if (f.customerId) where.customerId = f.customerId;
  if (f.from || f.to) {
    where.createdAt = {
      ...(f.from ? { gte: f.from } : {}),
      ...(f.to ? { lt: new Date(f.to.getTime() + DAY_MS) } : {}),
    };
  }
  if (f.q) {
    where.OR = [
      { invoiceNumber: { contains: f.q, mode: "insensitive" } },
      { customer: { name: { contains: f.q, mode: "insensitive" } } },
    ];
  }
  return where;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

class InvoiceService {
  constructor(private readonly prisma: TenantPrismaClient) {}

  // A visit that can be invoiced: exists, has no invoice yet, and is COMPLETED.
  private async loadInvoiceableVisit(visitId: string): Promise<InvoiceVisit> {
    const visit = await this.prisma.visit.findUnique({
      where: { id: visitId },
      include: visitInvoiceInclude,
    });
    if (!visit) throw new AppError(404, "Visit not found");
    if (isInvoiced(visit)) throw new AppError(409, "Visit already has an invoice", "ALREADY_INVOICED");
    if (visit.status !== VisitStatus.COMPLETED) {
      throw new AppError(409, "Only completed visits can be invoiced", "VISIT_NOT_COMPLETED");
    }
    return visit;
  }

  // The billing group of an invoiceable visit: the visit that carries the shared payment (the anchor) and every
  // service completed with it (billedWithVisitId = anchor), completed and not yet invoiced, in stop order. A visit
  // completed on its own is a group of one. `payment` is the group's payment (on the anchor).
  private async loadInvoiceGroup(visitId: string) {
    const visit = await this.loadInvoiceableVisit(visitId);
    const anchorId = visit.billedWithVisitId ?? visit.id;
    const group = await this.prisma.visit.findMany({
      where: { OR: [{ id: anchorId }, { billedWithVisitId: anchorId }], status: VisitStatus.COMPLETED },
      include: visitInvoiceInclude,
      orderBy: STOP_ORDER,
    });
    const members = group.filter((v) => !isInvoiced(v));
    if (!members.some((v) => v.id === visit.id)) members.push(visit);
    const payment = group.find((v) => v.payment)?.payment ?? visit.payment;
    return { visit, members, payment };
  }

  async listCustomerInvoices(customerId: string) {
    // BUG-009: an unknown customer is a 404, not an empty list.
    if (!(await this.prisma.customer.findUnique({ where: { id: customerId }, select: { id: true } }))) {
      throw new AppError(404, "Customer not found");
    }
    const invoices = await this.prisma.invoice.findMany({
      where: { customerId },
      orderBy: { createdAt: "desc" },
      include: { visit: { select: { payment: { select: { id: true, status: true, method: true } } } } },
    });
    return invoices.map((inv) => ({
      id: inv.id,
      invoiceNumber: inv.invoiceNumber,
      status: inv.status,
      amount: inv.amount.toNumber(),
      dueDate: inv.dueDate,
      paidAt: inv.paidAt,
      sentToCustomer: inv.sentToCustomer,
      sentAt: inv.sentAt,
      createdAt: inv.createdAt,
      visitId: inv.visitId ?? null,
      payment: inv.visit?.payment ?? null,
    }));
  }

  // GET /invoices (GAP-028) — newest first.
  async listInvoices(filters: InvoiceListFilters, page: number, pageSize: number) {
    const where = invoiceWhere(filters);
    const [total, invoices] = await Promise.all([
      this.prisma.invoice.count({ where }),
      this.prisma.invoice.findMany({
        where,
        include: invoiceListInclude,
        orderBy: { createdAt: "desc" },
        take: pageSize,
        skip: (page - 1) * pageSize,
      }),
    ]);
    return {
      rows: invoices.map((inv) => ({
        id: inv.id,
        invoiceNumber: inv.invoiceNumber,
        customer: { id: inv.customer.id, name: inv.customer.name },
        total: inv.amount.toNumber(),
        status: inv.status,
        overdue: inv.status === InvoiceStatus.SENT && inv.dueDate != null && inv.dueDate < startOfUtcDay(new Date()),
        issuedAt: inv.createdAt,
        dueDate: inv.dueDate,
        paidAt: inv.paidAt,
        paymentMethod: invoicePaymentMethod(inv),
        visitId: inv.visitId ?? null,
      })),
      pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
    };
  }

  // GET /invoices/export.csv — every matching row, flattened for CSV.
  async exportInvoices(filters: InvoiceListFilters) {
    const invoices = await this.prisma.invoice.findMany({
      where: invoiceWhere(filters),
      include: invoiceListInclude,
      orderBy: { createdAt: "desc" },
    });
    return invoices.map((inv) => ({
      invoiceNumber: inv.invoiceNumber,
      customerId: inv.customer.id,
      customerName: inv.customer.name,
      total: inv.amount.toNumber().toFixed(2),
      status: inv.status,
      issuedAt: inv.createdAt,
      dueDate: inv.dueDate,
      paidAt: inv.paidAt,
      paymentMethod: invoicePaymentMethod(inv),
    }));
  }

  // Richer than listCustomerInvoices: adds line items, technician, visit
  // date and a VAT/subtotal breakdown — the same data getRenderData()
  // assembles for the PDF, but tolerant of a standalone invoice with no
  // linked visit (getRenderData() 409s in that case; this degrades
  // gracefully instead, since a plain JSON detail view is also meant to
  // work for invoices that were never tied to a visit).
  async getInvoice(invoiceId: string) {
    const invoice = await this.prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        customer: { select: { id: true, name: true, email: true, phone: true, paymentMethod: true } },
        visit: { include: visitInvoiceInclude },
        lines: savedLinesInclude,
      },
    });
    if (!invoice) throw new AppError(404, "Invoice not found");

    const settings = await getCachedBusinessSettings(this.prisma);
    const total = invoice.amount.toNumber();
    const visit = invoice.visit;
    const { lineItems, subtotal, vatAmount } = savedLineItems(invoice, visit, settings);

    return {
      id: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      status: invoice.status,
      amount: total,
      dueDate: invoice.dueDate,
      paidAt: invoice.paidAt,
      notes: invoice.notes,
      sentToCustomer: invoice.sentToCustomer,
      sentAt: invoice.sentAt,
      createdAt: invoice.createdAt,
      customerId: invoice.customerId,
      visitId: invoice.visitId ?? null,
      visitDate: visit?.date ?? null,
      technicianName: visit?.technician?.name ?? null,
      roundName: visit?.round?.name ?? null,
      paymentMethod: invoicePaymentMethod(invoice),
      customer: {
        name: invoice.customer.name,
        email: invoice.customer.email,
        phone: invoice.customer.phone,
        addressLine: visit?.property.addressLine ?? null,
        postcode: visit?.property.postcode ?? null,
      },
      lineItems,
      subtotal,
      vatAmount,
    };
  }

  // A5 + D-7: delivered through GHL using the tenant's "Invoice Ready"
  // template. PAID/VOID invoices can't be sent; an already-SENT invoice needs
  // resend: true. The invoice only flips to SENT once GHL accepts.
  async sendInvoice(invoiceId: string, opts: { channel?: MessageChannel; resend?: boolean } = {}) {
    const invoice = await this.prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: { customer: { select: { name: true, paymentMethod: true } }, visit: invoiceListInclude.visit },
    });
    if (!invoice) throw new AppError(404, "Invoice not found");
    if (invoice.status === InvoiceStatus.PAID || invoice.status === InvoiceStatus.VOID) {
      throw new AppError(409, `Invoice is ${invoice.status.toLowerCase()} and cannot be sent`, "INVOICE_NOT_SENDABLE");
    }
    if (invoice.status === InvoiceStatus.SENT && !opts.resend) {
      throw new AppError(409, "Invoice has already been sent", "INVOICE_ALREADY_SENT");
    }

    const messages = createMessageService(this.prisma);
    const prep = await messages.prepare(invoice.customerId, opts.channel, { preferred: MessageChannel.EMAIL });
    const settings = await getCachedBusinessSettings(this.prisma);
    const template = await loadTemplate(this.prisma, TEMPLATE_NAMES.INVOICE, FALLBACK_BODIES.INVOICE);
    // SMS / WhatsApp: the card link goes in the text itself, under the same rules as the email's "Pay online" button.
    const textLink =
      prep.channel === MessageChannel.EMAIL
        ? undefined
        : (await invoicePaymentInfo(this.prisma, { invoice, method: invoicePaymentMethod(invoice), bank: null, settings })).cta?.url;
    const rendered = renderTemplate(
      template.body,
      invoiceTemplateVars({
        customerName: invoice.customer.name,
        invoiceNumber: invoice.invoiceNumber,
        amount: invoice.amount.toNumber(),
        dueDate: invoice.dueDate,
        currency: settings?.currency,
        businessName: settings?.businessName,
        paymentLink: textLink,
      })
    );
    const body = textLink && !rendered.includes(textLink) ? `${rendered}\n\nPay online: ${textLink}` : rendered;
    // EMAIL: tenant subject, inline summary with payment details and reference, PDF attached when it can be rendered.
    // Without Gotenberg the email still goes out (summary only) and `pdfAttached` is false.
    let emailOpts: Record<string, unknown> = {};
    let pdfAttached: boolean | undefined;
    if (prep.channel === MessageChannel.EMAIL) {
      const money = `${settings?.currency ?? "£"}${invoice.amount.toNumber().toFixed(2)}`;
      const summary: Array<[string, string]> = [
        ["Invoice", invoice.invoiceNumber],
        ["Amount", money],
        ["Due", invoice.dueDate ? toDateStr(invoice.dueDate) : ""],
        ["Payment reference", invoice.invoiceNumber],
      ].filter(([, v]) => v) as Array<[string, string]>;
      let attachments: Array<{ filename: string; contentType: string; content: Buffer }> | undefined;
      pdfAttached = false;
      let bank: InvoicePayBank | null = null;
      try {
        const data = await this.getRenderData(invoiceId);
        bank = data.business.bank;
        const pdf = await renderHtmlToPdf(invoiceHtml(data));
        attachments = [{ filename: `${invoice.invoiceNumber}.pdf`, contentType: "application/pdf", content: pdf }];
        pdfAttached = true;
      } catch (err) {
        console.error(`[invoices] invoice ${invoice.invoiceNumber} emailed without the PDF:`, (err as Error).message);
      }
      // How to pay depends on the customer's payment method: Stripe link, bank details, or neither (see invoice-payment-info).
      const pay = await invoicePaymentInfo(this.prisma, { invoice, method: invoicePaymentMethod(invoice), bank, settings });
      summary.push(...pay.rows);
      const vars = invoiceTemplateVars({
        customerName: invoice.customer.name,
        invoiceNumber: invoice.invoiceNumber,
        amount: invoice.amount.toNumber(),
        dueDate: invoice.dueDate,
        currency: settings?.currency,
        businessName: settings?.businessName,
        paymentLink: pay.cta?.url,
      });
      emailOpts = {
        subject: template.subject
          ? renderTemplate(template.subject, vars)
          : `Invoice ${invoice.invoiceNumber} from ${settings?.businessName ?? "your service provider"}`,
        transactional: true,
        summary,
        ...(pay.cta ? { cta: pay.cta } : {}),
        ...(attachments ? { attachments } : {}),
      };
    }
    const sent = await messages.deliver(prep, body, { templateId: template.id, ...emailOpts });

    const updated = await this.prisma.invoice.update({
      where: { id: invoiceId },
      data: { status: InvoiceStatus.SENT, sentToCustomer: true, sentAt: new Date() },
    });

    return {
      id: updated.id,
      invoiceNumber: updated.invoiceNumber,
      status: updated.status,
      sentToCustomer: updated.sentToCustomer,
      sentAt: updated.sentAt,
      messageId: sent.messageId,
      channel: sent.channel,
      ...(pdfAttached === undefined ? {} : { pdfAttached }),
    };
  }

  // A7: record a manual (BACS / cheque / cash) payment against an invoice.
  // Creates or updates the visit's Payment row, marks the invoice PAID, logs
  // the activity, then runs the A3 hold auto-release.
  async markPaid(invoiceId: string, input: MarkPaidInput, actor?: { id?: string; role?: string }) {
    const invoice = await this.prisma.invoice.findUnique({ where: { id: invoiceId } });
    if (!invoice) throw new AppError(404, "Invoice not found");
    // BUG-009: validated after the lookup, so an unknown invoice is a 404 whatever the body says.
    if (!MANUAL_PAYMENT_METHODS.includes(input.method)) {
      throw new AppError(400, `method must be one of: ${MANUAL_PAYMENT_METHODS.join(", ")}`);
    }
    if (invoice.status === InvoiceStatus.PAID) throw new AppError(409, "Invoice is already paid", "INVOICE_ALREADY_PAID");
    if (invoice.status === InvoiceStatus.VOID) throw new AppError(409, "Invoice is void", "INVOICE_VOID");

    const total = invoice.amount.toNumber();
    if (input.amount !== undefined && Math.abs(input.amount - total) >= 0.005) {
      throw new AppError(
        400,
        `Amount ${input.amount.toFixed(2)} does not match the invoice total ${total.toFixed(2)} (part payments are not supported)`,
        "AMOUNT_MISMATCH"
      );
    }
    const paidAt = input.paidAt ?? new Date();
    const method = input.method as PaymentMethod;

    // BE-07: the status checks live INSIDE the transaction as conditional updates, so two concurrent "mark paid"
    // clicks (or a click racing a Stripe webhook) cannot both settle the invoice or write two payments.
    const { updatedInvoice, payment } = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.invoice.updateMany({
        where: { id: invoice.id, status: { in: [InvoiceStatus.DRAFT, InvoiceStatus.SENT] } },
        data: { status: InvoiceStatus.PAID, paidAt },
      });
      if (claimed.count === 0) {
        const fresh = await tx.invoice.findUnique({ where: { id: invoice.id }, select: { status: true } });
        if (fresh?.status === InvoiceStatus.VOID) throw new AppError(409, "Invoice is void", "INVOICE_VOID");
        throw new AppError(409, "Invoice is already paid", "INVOICE_ALREADY_PAID");
      }

      const existing = invoice.visitId
        ? await tx.payment.findUnique({ where: { visitId: invoice.visitId } })
        : null;
      const paymentData = { amount: invoice.amount, method, status: PaymentStatus.PAID, paidAt, reference: input.reference ?? null };
      let payment;
      if (!existing) {
        payment = await tx.payment.create({
          data: { ...paymentData, customerId: invoice.customerId, visitId: invoice.visitId ?? undefined },
        });
      } else if (existing.status === PaymentStatus.PAID) {
        payment = existing; // already settled elsewhere (e.g. Stripe): keep its method and reference
      } else if (!MANUALLY_SETTLEABLE.includes(existing.status)) {
        throw new AppError(409, `A ${existing.status} payment cannot be marked paid`, "PAYMENT_NOT_SETTLEABLE");
      } else {
        const won = await tx.payment.updateMany({ where: { id: existing.id, status: existing.status }, data: paymentData });
        if (won.count === 0) throw new AppError(409, "The payment changed while you were saving. Reload and try again.", "PAYMENT_CHANGED");
        payment = (await tx.payment.findUnique({ where: { id: existing.id } }))!;
      }
      const updatedInvoice = (await tx.invoice.findUnique({ where: { id: invoice.id } }))!;
      const ref = input.reference ? `, ref ${input.reference}` : "";
      await tx.activityLog.create({
        data: {
          type: "INVOICE_MARKED_PAID",
          message: `Invoice ${invoice.invoiceNumber} marked paid (${method}${ref})`,
          actorId: actor?.id ?? null,
          actorRole: actor?.role ?? null,
        },
      });
      return { updatedInvoice, payment };
    });

    queueGhlEvent(this.prisma, "payment.collected", invoice.customerId).catch(console.error);
    await releaseHoldIfSettled(this.prisma, invoice.customerId);
    // NOTIF-03: the other office users see it too (not the person who clicked).
    await notifyInvoicePaid(this.prisma, invoice, actor?.id);

    return {
      invoice: {
        id: updatedInvoice.id,
        invoiceNumber: updatedInvoice.invoiceNumber,
        status: updatedInvoice.status,
        paidAt: updatedInvoice.paidAt,
        amount: updatedInvoice.amount.toNumber(),
      },
      payment: {
        id: payment.id,
        status: payment.status,
        method: payment.method,
        amount: payment.amount.toNumber(),
        paidAt: payment.paidAt,
        reference: payment.reference,
      },
    };
  }

  // Assemble the full renderable invoice from a *saved* invoice row (preview
  // refuses once an invoice exists, so this is its sibling for the PDF path).
  async getRenderData(invoiceId: string): Promise<InvoiceRenderData> {
    const invoice = await this.prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: { visit: { include: visitInvoiceInclude }, lines: savedLinesInclude },
    });
    if (!invoice) throw new AppError(404, "Invoice not found");
    const visit = invoice.visit;
    if (!visit) throw new AppError(409, "Invoice has no linked visit to render");

    const settings = await getCachedBusinessSettings(this.prisma);

    const total = invoice.amount.toNumber();
    const { lineItems, subtotal, vatAmount } = savedLineItems(invoice, visit, settings);

    const customer = visit.property.customer;

    return {
      invoiceNumber: invoice.invoiceNumber,
      invoiceDate: toDateStr(invoice.createdAt),
      visitDate: toDateStr(visit.date),
      dueDate: invoice.dueDate ? toDateStr(invoice.dueDate) : null,
      paymentMethod: visit.paymentMethod ?? customer.paymentMethod ?? null,
      status: invoice.status,
      currency: settings?.currency ?? "£",
      customer: {
        name: customer.name,
        addressLine: visit.property.addressLine,
        postcode: visit.property.postcode ?? null,
        email: customer.email ?? null,
        phone: customer.phone ?? null,
      },
      lineItems,
      subtotal,
      vatAmount,
      total,
      amount: total,
      business: invoiceBusiness(settings),
      paymentReference: invoice.invoiceNumber,
    };
  }

  // One invoice for the visit's billing group (every service done with it), one stored line per service.
  async createInvoice(input: CreateInvoiceInput) {
    const { members, payment } = await this.loadInvoiceGroup(input.visitId);
    const visit = members[0];
    const settings = await getCachedBusinessSettings(this.prisma);

    const lines = members.map((m) => lineFor(m, settings));
    const total = new Prisma.Decimal(round2(lines.reduce((sum, l) => sum + l.gross, 0)));
    const dueDate = input.dueDate ? new Date(input.dueDate) : defaultDueDate(settings);

    // A2: a visit whose payment is already PAID (e.g. cash taken at the door)
    // gets a PAID invoice, so it never counts as debt or blocks the next visit.
    const alreadyPaid = payment?.status === PaymentStatus.PAID;

    const invoice = await this.prisma.$transaction(async (tx) => {
      await lockInvoiceNumbering(tx);
      const invoiceNumber = await nextInvoiceNumber(tx);
      return tx.invoice.create({
        data: {
          invoiceNumber,
          customerId: visit.property.customer.id,
          visitId: visit.id,
          amount: total,
          dueDate,
          notes: input.notes ?? null,
          status: alreadyPaid ? InvoiceStatus.PAID : InvoiceStatus.DRAFT,
          paidAt: alreadyPaid ? payment?.paidAt ?? new Date() : null,
          sentToCustomer: false,
          lines: {
            create: lines.map((l, i) => ({
              visitId: l.visit.id,
              description: l.description,
              netAmount: l.net,
              vatAmount: l.vat,
              amount: l.gross,
              sortOrder: i,
            })),
          },
        },
      });
    });
    if (alreadyPaid) await releaseHoldIfSettled(this.prisma, visit.property.customer.id);

    return {
      id: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      status: invoice.status,
      sentToCustomer: invoice.sentToCustomer,
      sentAt: invoice.sentAt,
      dueDate: invoice.dueDate,
      total: total.toNumber(),
    };
  }

  // A1: invoice created automatically when a visit is completed. Idempotent
  // (a visit that already has an invoice — e.g. from "Create invoices for
  // today" — returns null) and it follows the bulk skip rules: a visit or
  // customer on payment hold is left for the office. Never throws for those
  // expected cases; a real failure propagates to the caller.
  async autoCreateForCompletedVisit(visitId: string): Promise<{ invoiceId: string; status: InvoiceStatus } | null> {
    try {
      const visit = await this.loadInvoiceableVisit(visitId);
      if (visit.paymentHold || visit.property.customer.holdNextClean) return null;
      const invoice = await this.createInvoice({ visitId, sendEmail: false });
      return { invoiceId: invoice.id, status: invoice.status };
    } catch (err) {
      if (err instanceof AppError && err.code === "ALREADY_INVOICED") return null;
      if ((err as { code?: string }).code === "P2002") return null; // lost a race to another creator
      throw err;
    }
  }

  async previewInvoice(visitId: string): Promise<InvoicePreview> {
    const { members } = await this.loadInvoiceGroup(visitId);
    const visit = members[0];

    const [settings, invoiceNumber] = await Promise.all([
      getCachedBusinessSettings(this.prisma),
      nextInvoiceNumber(this.prisma),
    ]);

    const lines = members.map((m) => lineFor(m, settings));
    const subtotal = round2(lines.reduce((sum, l) => sum + l.net, 0));
    const vatAmount = round2(lines.reduce((sum, l) => sum + l.vat, 0));
    const total = round2(lines.reduce((sum, l) => sum + l.gross, 0));

    const customer = visit.property.customer;

    return {
      invoiceNumber,
      invoiceDate: toDateStr(new Date()),
      visitDate: toDateStr(visit.date),
      dueDate: toDateStr(defaultDueDate(settings)),
      paymentMethod: visit.paymentMethod ?? customer.paymentMethod ?? null,
      customer: {
        name: customer.name,
        addressLine: visit.property.addressLine,
        postcode: visit.property.postcode ?? null,
        email: customer.email ?? null,
        phone: customer.phone ?? null,
      },
      lineItems: lines.map(lineItemOf),
      subtotal,
      vatAmount,
      total,
      amount: total,
      currency: settings?.currency ?? "£",
      business: invoiceBusiness(settings),
      paymentReference: invoiceNumber,
    };
  }

  // B5: what "Create invoices for today" would do for one date. Shared by
  // the preview and the create, so the two can't disagree.
  async previewBulk(date: Date, excludeVisitIds: string[] = []) {
    const day = startOfUtcDay(date);
    const visits = await this.prisma.visit.findMany({
      where: {
        date: { gte: day, lt: new Date(day.getTime() + DAY_MS) },
        status: { not: VisitStatus.CANCELLED },
        ...(excludeVisitIds.length ? { id: { notIn: excludeVisitIds } } : {}),
      },
      include: visitInvoiceInclude,
      orderBy: [{ date: "asc" }, { id: "asc" }],
    });
    const settings = await getCachedBusinessSettings(this.prisma);

    const items: Array<{
      visitId: string; visitIds: string[]; customerName: string; address: string;
      amount: number; vat: number; total: number; paymentMethod: PaymentMethod | null;
    }> = [];
    const skipped: Array<{ visitId: string; customerName: string; reason: BulkSkipReason }> = [];

    // One item per billing group (services completed together are invoiced together).
    const groups = new Map<string, typeof visits>();
    for (const v of visits) {
      const customer = v.property.customer;
      let reason: BulkSkipReason | null = null;
      if (isInvoiced(v)) reason = "ALREADY_INVOICED";
      else if (v.status !== VisitStatus.COMPLETED) reason = "NOT_COMPLETED";
      else if (v.paymentHold || customer.holdNextClean) reason = "ON_HOLD";
      if (reason) {
        skipped.push({ visitId: v.id, customerName: customer.name, reason });
        continue;
      }
      const key = v.billedWithVisitId ?? v.id;
      const bucket = groups.get(key);
      if (bucket) bucket.push(v);
      else groups.set(key, [v]);
    }
    for (const members of groups.values()) {
      const lead = members[0];
      const customer = lead.property.customer;
      const lines = members.map((m) => lineFor(m, settings));
      items.push({
        visitId: lead.id,
        visitIds: members.map((m) => m.id),
        customerName: customer.name,
        address: [lead.property.addressLine, lead.property.postcode].filter(Boolean).join(", "),
        amount: round2(lines.reduce((sum, l) => sum + l.net, 0)),
        vat: round2(lines.reduce((sum, l) => sum + l.vat, 0)),
        total: round2(lines.reduce((sum, l) => sum + l.gross, 0)),
        paymentMethod: lead.paymentMethod ?? customer.paymentMethod ?? null,
      });
    }

    const sum = items.reduce((s, i) => s + i.total, 0);
    return { items, skipped, totals: { count: items.length, amount: sum.toFixed(2) } };
  }

  // B5: per-item creation with partial-failure reporting — one bad visit
  // doesn't roll back the rest. sendNow sends each new invoice through A5; an
  // invoice that was created but couldn't be sent appears in both lists.
  async createBulk(
    date: Date,
    excludeVisitIds: string[] = [],
    opts: { sendNow?: boolean; channel?: MessageChannel } = {}
  ) {
    const { items } = await this.previewBulk(date, excludeVisitIds);
    const created: Array<{ visitId: string; invoiceId: string; invoiceNumber: string; total: number; sent?: boolean }> = [];
    const failed: Array<{ visitId: string; invoiceId?: string; error: string }> = [];

    for (const item of items) {
      let invoice: Awaited<ReturnType<InvoiceService["createInvoice"]>>;
      try {
        invoice = await this.createInvoice({ visitId: item.visitId, sendEmail: false });
      } catch (err) {
        failed.push({ visitId: item.visitId, error: (err as Error).message });
        continue;
      }
      const row = { visitId: item.visitId, invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, total: invoice.total };
      created.push(row);
      if (!opts.sendNow) continue;
      try {
        await this.sendInvoice(invoice.id, { channel: opts.channel });
        Object.assign(row, { sent: true });
      } catch (err) {
        Object.assign(row, { sent: false });
        failed.push({ visitId: item.visitId, invoiceId: invoice.id, error: `Invoice created but not sent: ${(err as Error).message}` });
      }
    }

    const sum = created.reduce((s, c) => s + c.total, 0);
    return { created, failed, totals: { count: created.length, amount: sum.toFixed(2) } };
  }
}

export function createInvoiceService(prisma: TenantPrismaClient) {
  return new InvoiceService(prisma);
}
