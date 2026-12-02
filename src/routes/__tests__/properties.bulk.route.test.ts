import { it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";

// POST /properties/bulk: real route, role guard, parser and import engine over
// an in-memory tenant client.

const logActivity = vi.fn();
vi.mock("../../services/reports.service", () => ({ createReportsService: vi.fn(() => ({ logActivity })) }));
const geocodeAddress = vi.fn();
vi.mock("../../integrations/geocoding/client", async (orig) => ({
  ...(await orig<typeof import("../../integrations/geocoding/client")>()),
  geocodeAddress: (...a: unknown[]) => geocodeAddress(...a),
}));
vi.mock("../../middleware/requireAuth", () => ({ requireAuth: (_q: any, _s: any, n: any) => n() }));
vi.mock("../../middleware/requireTenantAccess", () => ({ requireTenantAccess: (_q: any, _s: any, n: any) => n() }));

import { propertiesRouter } from "../properties";
import { errorHandler } from "../../lib/error-handler";

type Row = Record<string, any>;

function makeDb(customers: Row[] = []) {
  const byIds = (rows: Row[]) => (args: any) => Promise.resolve(rows.filter((r) => args.where.id.in.includes(r.id)));
  const createMany = (rows: Row[]) => vi.fn(async ({ data }: { data: Row[] }) => void rows.push(...data));
  const properties: Row[] = [];
  const plans: Row[] = [];
  const attempts: Row[] = [];
  const prisma = {
    businessSettings: {
      findFirst: vi.fn().mockResolvedValue({ setupCompleted: true, completedSteps: [1, 9], defaultPaymentMethod: "BACS" }),
      upsert: vi.fn(),
    },
    service: { findMany: byIds([{ id: "gutters", name: "Gutters", defaultPrice: 40, active: true }, { id: "windows", name: "Windows", defaultPrice: 15, active: true }]) },
    serviceArea: { findMany: byIds([{ id: "area1" }, { id: "area2" }]) },
    round: {
      findMany: byIds([
        { id: "r1", status: "ACTIVE", frequency: "FOUR_WEEKLY", defaultDay: "MON", serviceAreaId: "area1" },
        { id: "r2", status: "ACTIVE", frequency: "FOUR_WEEKLY", defaultDay: "MON", serviceAreaId: "area2" },
      ]),
    },
    customer: {
      findMany: (args: any) =>
        args.where.id ? byIds(customers)(args) : Promise.resolve(customers.filter((c) => c.status !== args.where.status?.not)),
      createMany: createMany(customers),
      update: vi.fn(),
    },
    property: { findMany: byIds(properties), createMany: createMany(properties), update: vi.fn().mockResolvedValue({}) },
    servicePlan: { findMany: byIds(plans), createMany: createMany(plans) },
    bulkImportAttempt: {
      findUnique: async ({ where }: any) => attempts.find((a) => a.idempotencyKey === where.idempotencyKey) ?? null,
      create: async ({ data }: any) => void attempts.push(data),
    },
    $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
  };
  return { prisma, customers, properties, plans };
}

function post(db: ReturnType<typeof makeDb>, properties: Row[], extra: Row = {}, role: string | null = "ADMIN") {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.tenantPrisma = db.prisma;
    req.profile = role === null ? undefined : { id: "prof1", role };
    next();
  });
  app.use("/properties", propertiesRouter);
  app.use(errorHandler);
  return request(app).post("/properties/bulk").send({ properties, ...extra });
}

const row = (over: Row = {}): Row => ({
  customerName: "Jo", phone: "07700900201", fullAddress: "1 High St", postcode: "NE66 1AA",
  serviceAreaId: "area1", roundId: "r1", price: 20, ...over,
});
const existing = (over: Row = {}): Row => ({ id: "c1", name: "Jo Old", phone: "07700900201", email: "jo@x.com", status: "ACTIVE", ...over });

beforeEach(() => {
  vi.clearAllMocks();
  logActivity.mockResolvedValue(undefined);
  geocodeAddress.mockResolvedValue({ result: null, error: "none" });
});

it("works after setup is complete: rows sharing a mobile or email become one customer, with one plan per service at catalogue price", async () => {
  const db = makeDb();
  const res = await post(db, [
    row({ email: "jo@x.com", serviceIds: ["windows", "gutters"] }),
    row({ phone: "+44 7700 900201", fullAddress: "2 High St" }),
    row({ phone: "07000000009", email: "JO@x.com", fullAddress: "3 High St" }),
    row({ phone: "07000000001", customerName: "Sam" }),
  ], {}, "MANAGER");
  expect(res.status).toBe(201);
  expect(res.body).toMatchObject({ created: 4, failed: 0, errors: [] });
  expect(db.customers.map((c) => c.name)).toEqual(["Jo", "Sam"]);
  expect(db.properties.map((p) => p.customerId)).toEqual([0, 0, 0, 1].map((i) => db.customers[i].id));
  const first = db.plans.filter((p) => p.propertyId === db.properties[0].id);
  expect(first.map((p) => [p.serviceId, p.price])).toEqual([["windows", 15], ["gutters", 40]]);
  expect(db.prisma.businessSettings.upsert).not.toHaveBeenCalled(); // step 9 already recorded
});

it("adds properties to an existing customer by mobile, then email, without changing the customer", async () => {
  const db = makeDb([existing()]);
  const res = await post(db, [row({ customerName: "New name" }), row({ phone: "07000000002", email: "jo@x.com" })]);
  expect(res.body.results.map((r: Row) => r.customerMatched)).toEqual([true, true]);
  expect(db.properties.map((p) => p.customerId)).toEqual(["c1", "c1"]);
  expect(db.customers).toEqual([existing()]);
  expect(db.prisma.customer.update).not.toHaveBeenCalled();
});

it("plans take the row's payment method, else the matched customer's own, else the business default", async () => {
  const db = makeDb([existing({ paymentMethod: "GOCARDLESS" }), existing({ id: "c2", phone: "07000000006", email: null, paymentMethod: null })]);
  await post(db, [row(), row({ paymentMethod: "CASH" }), row({ phone: "07000000006" }), row({ phone: "07000000007" })]);
  expect(db.plans.map((p) => p.paymentMethod)).toEqual(["GOCARDLESS", "CASH", "BACS", "BACS"]);
});

it("an earlier row's mobile is matched when that row joined an existing customer by email", async () => {
  const db = makeDb([existing({ phone: null })]);
  await post(db, [row({ phone: "07000000003", email: "jo@x.com" }), row({ phone: "07000000003" })]);
  expect(db.properties.map((p) => p.customerId)).toEqual(["c1", "c1"]);
});

it("an earlier row's mobile wins over an existing customer's email", async () => {
  const db = makeDb([existing({ phone: null })]);
  await post(db, [row({ phone: "07000000004" }), row({ phone: "07000000004", email: "jo@x.com" })]);
  expect(db.customers).toHaveLength(2);
  expect(db.properties.map((p) => p.customerId)).toEqual([db.customers[1].id, db.customers[1].id]);
});

it("never matches a cancelled customer; an explicit cancelled customerId is a row error", async () => {
  const db = makeDb([existing({ status: "CANCELLED" }), existing({ id: "c2", phone: "07000000005", email: null })]);
  const res = await post(db, [row(), row({ customerId: "c1" }), row({ customerId: "c2" })]);
  expect(res.status).toBe(201);
  expect(res.body.errors).toEqual([expect.objectContaining({ row: 1, field: "customerId", message: expect.stringContaining("cancelled") })]);
  expect(db.customers).toHaveLength(3);
  expect(db.properties.map((p) => p.customerId)).toEqual([db.customers[2].id, "c2"]);
});

it("a round outside the row's service area is a row error, at its original index, and the good rows save", async () => {
  const db = makeDb();
  const res = await post(db, [row({ postcode: undefined }), row({ roundId: "r2" }), row()]);
  expect(res.status).toBe(201);
  expect(res.body).toMatchObject({ created: 1, failed: 2 });
  expect(res.body.errors.map((e: Row) => [e.row, e.field])).toEqual([[0, "postcode"], [1, "roundId"]]);
  expect(res.body.errors[1].message).toContain("different service area");
});

it("400 with the same body when every row failed; nothing logged or geocoded", async () => {
  const db = makeDb();
  const res = await post(db, [row({ roundId: "r2" })]);
  expect(res.status).toBe(400);
  expect(res.body).toMatchObject({ created: 0, failed: 1, results: [], errors: [expect.objectContaining({ row: 0, field: "roundId" })] });
  expect(logActivity).not.toHaveBeenCalled();
  expect(geocodeAddress).not.toHaveBeenCalled();
});

it.each([["TECHNICIAN"], [null]])("%s is refused", async (role) => {
  const db = makeDb();
  expect((await post(db, [row()], {}, role)).status).toBe(403);
  expect(db.properties).toHaveLength(0);
});

it("logs one activity and geocodes each property; a replay is 201 and repeats neither", async () => {
  const db = makeDb();
  const rows = [row(), row({ fullAddress: "2 High St" })];
  expect((await post(db, rows, { idempotencyKey: "k1" })).status).toBe(201);
  await vi.waitFor(() => expect(db.prisma.property.update).toHaveBeenCalledTimes(2));
  expect(geocodeAddress.mock.calls.map(([a]) => a.addressLine)).toEqual(["1 High St", "2 High St"]);
  expect(logActivity.mock.calls).toEqual([["PROPERTY_ADDED", "Properties imported: 2", "prof1", "ADMIN"]]);

  const replay = await post(db, rows, { idempotencyKey: "k1" });
  expect(replay.status).toBe(201);
  expect(replay.body).toMatchObject({ created: 2, results: [], idempotent: true });
  expect(db.properties).toHaveLength(2);
  expect(logActivity).toHaveBeenCalledTimes(1);
  expect(geocodeAddress).toHaveBeenCalledTimes(2);
});

it("responds before geocoding finishes, and a failed activity log does not fail the import", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  geocodeAddress.mockReturnValue(new Promise(() => undefined));
  logActivity.mockRejectedValue(new Error("log down"));
  const db = makeDb();
  expect((await post(db, [row(), row()])).status).toBe(201);
  expect(geocodeAddress).toHaveBeenCalledTimes(1); // the second waits for the first
  await vi.waitFor(() => expect(logged).toHaveBeenCalledWith(expect.objectContaining({ message: "log down" })));
  logged.mockRestore();
});
