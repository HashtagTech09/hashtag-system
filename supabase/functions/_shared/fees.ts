// Server copy of the parent-flow fee rules, so the order amount is decided by the server.
// Ported 1:1 from src/lib/enrollmentUtils.ts, src/lib/dropInPricing.ts,
// src/lib/dropInAdjustment.ts and src/lib/styleHierarchy.ts (origin/main 3559e18).
// src/lib/serverFeeParity.test.ts runs the same inputs through both copies; keep them equal.
// The numbers here are NOT a finance ruling: they mirror what the parent screens charge today.
// Pure TypeScript, no imports.

export const REGULAR_PRICE = 3200;
export const GRID_PRICE = 7667;
export const REG_FEE = 590;
export const GST_RATE = 0.18;
export const PLAN_FIXED_TOTALS: Record<string, number> = { "5R1G": 26500, "10R2G": 50000 };
export const PLAN_BATCH_FIXED_TOTALS: Record<string, Record<number, number>> = { "2R1G": { 2: 30800, 3: 44700 } };
export const DEFAULT_DROP_IN_TOTAL = 760;
export const DEFAULT_LONG_DROP_IN_TOTAL = 1540;
export const DROP_IN_LONG_SLOT_MINUTES = 150;
const STYLE_HIERARCHY: Record<string, number> = { Jazz: 1, Ballet: 2, Modern: 3, "Hip Hop": 4, Heels: 5 };

export interface PlanCycle {
  id: number;
  name?: string;
  start_date: string;
  end_date: string | null;
  plan_type: string;
  is_active?: boolean;
  grace_days?: number | null;
  registration_deadline?: string | null;
}

export interface SubPlan {
  id: number;
  name?: string;
  total_regular_cycles: number;
  total_grid_cycles: number;
}

export type BatchLite = { id: number; name?: string | null; style_base?: string | null };

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
export function todayIST(now = new Date()): string {
  const ist = new Date(now.getTime() + now.getTimezoneOffset() * 60000 + IST_OFFSET_MS);
  return `${ist.getFullYear()}-${String(ist.getMonth() + 1).padStart(2, "0")}-${String(ist.getDate()).padStart(2, "0")}`;
}

export function getBatchDiscount(position: number): number {
  if (position <= 1) return 0;
  const tiers: Record<number, number> = { 2: 0.12, 3: 0.13, 4: 0.14 };
  return tiers[position] ?? 0.15;
}
export function getPlanKey(r: number, g: number) { return `${r}R${g}G`; }
export function roundToNearest100(n: number) { return Math.round(n / 100) * 100; }
function getFixedBatchTotal(planKey: string, batchCount: number): number | null {
  return PLAN_BATCH_FIXED_TOTALS[planKey]?.[batchCount] ?? null;
}
export function sortBatchesByHierarchy<T extends { style_base?: string | null }>(batches: T[]): T[] {
  const p = (s: string) => STYLE_HIERARCHY[s] ?? 99;
  return [...batches].sort((a, b) => p(a.style_base || "") - p(b.style_base || ""));
}

function addDays(date: string, days: number): string {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d.toISOString().split("T")[0];
}
export function getRegistrationDeadline(c: Pick<PlanCycle, "registration_deadline" | "start_date" | "grace_days">): string {
  return c.registration_deadline || addDays(c.start_date, c.grace_days || 14);
}
export function getStartCycleIndex(cycles: PlanCycle[], today: string): number {
  const openIdx = cycles.findIndex((c) => {
    if (today > getRegistrationDeadline(c)) return false;
    return (c.end_date || "2099-12-31") >= today;
  });
  if (openIdx !== -1) return openIdx;
  const futureIdx = cycles.findIndex((c) => c.start_date > today);
  return futureIdx !== -1 ? futureIdx : 0;
}
export function matchPlanCycles(plan: Pick<SubPlan, "total_regular_cycles" | "total_grid_cycles">, cycles: PlanCycle[], startIdx: number): PlanCycle[] | null {
  let needR = plan.total_regular_cycles ?? 0;
  let needG = plan.total_grid_cycles ?? 0;
  const totalNeeded = needR + needG;
  if (totalNeeded === 0) return null;
  const matched: PlanCycle[] = [];
  let i = startIdx;
  while ((needR > 0 || needG > 0) && i < cycles.length) {
    const c = cycles[i];
    if (c.plan_type === "regular" && needR > 0) { matched.push(c); needR--; }
    else if (c.plan_type === "grid" && needG > 0) { matched.push(c); needG--; }
    i++;
  }
  return matched.length === totalNeeded ? matched : null;
}
export function computeCycleAssignment(plan: SubPlan, cycles: PlanCycle[], startIdx: number) {
  const matched = matchPlanCycles(plan, cycles, startIdx);
  if (!matched) return null;
  return {
    startCycle: matched[0],
    endCycle: matched[matched.length - 1],
    regularCount: matched.filter((c) => c.plan_type === "regular").length,
    gridCount: matched.filter((c) => c.plan_type === "grid").length,
    matched,
  };
}
function getCycleForDate(cycles: PlanCycle[], date: string) {
  return cycles.find((c) => c.start_date <= date && (c.end_date || "2099-12-31") >= date) || null;
}
function isRenewalAcrossGridGap(latestEndDate: string, cycles: PlanCycle[], today: string): boolean {
  const latestCycle = getCycleForDate(cycles, latestEndDate);
  const targetCycle = getCycleForDate(cycles, today) || cycles[getStartCycleIndex(cycles, today)];
  if (!latestCycle || !targetCycle) return false;
  const latestIdx = cycles.findIndex((c) => c.id === latestCycle.id);
  const targetIdx = cycles.findIndex((c) => c.id === targetCycle.id);
  if (latestIdx === -1 || targetIdx === -1 || targetIdx <= latestIdx) return false;
  const skipped = cycles.slice(latestIdx + 1, targetIdx);
  if (!skipped.every((c) => c.plan_type === "grid")) return false;
  if (targetCycle.plan_type === "grid") return true;
  if (targetCycle.plan_type !== "regular") return false;
  return today <= getRegistrationDeadline(targetCycle);
}
export function detectStudentStatus(enrollments: { end_date: string }[], cycles: PlanCycle[], today: string) {
  if (!enrollments || enrollments.length === 0) return { status: "NEW", latestEndDate: null as string | null };
  const latest = enrollments[0].end_date;
  if (latest >= today) return { status: "REN", latestEndDate: latest };
  if (isRenewalAcrossGridGap(latest, cycles, today)) return { status: "REN", latestEndDate: latest };
  const activeCycle = cycles.find((c) => c.is_active);
  const graceDays = activeCycle?.grace_days || 14;
  const graceEnd = new Date(latest);
  graceEnd.setDate(graceEnd.getDate() + graceDays);
  if (today <= graceEnd.toISOString().split("T")[0]) return { status: "REN", latestEndDate: latest };
  return { status: "REV", latestEndDate: latest };
}

export function computeFeeBreakdown(p: {
  batchCount: number; regularCycles: number; gridCycles: number; detectedStatus: string;
  latestEndDate: string | null; dropInAmount: number; sortedBatches?: BatchLite[]; today: string;
  regFee?: number; gstRate?: number;
}) {
  const effRegFee = p.regFee ?? REG_FEE;
  const effGst = p.gstRate ?? GST_RATE;
  const planKey = getPlanKey(p.regularCycles, p.gridCycles);
  const fixedTotal = PLAN_FIXED_TOTALS[planKey];
  const isFixed = fixedTotal !== undefined;
  const isLongTerm = p.regularCycles + p.gridCycles >= 6;
  const isLateRenewal = p.detectedStatus === "REN" && p.latestEndDate ? p.today > p.latestEndDate : false;
  const feeWouldApply = p.detectedStatus === "NEW" || p.detectedStatus === "REV" || isLateRenewal;
  const applyRegFee = isLongTerm ? false : feeWouldApply;
  const regFee = applyRegFee ? effRegFee : 0;
  const perBatchFee = isFixed ? Math.round(fixedTotal / (1 + effGst)) : (p.regularCycles * REGULAR_PRICE) + (p.gridCycles * GRID_PRICE);
  const allocations = (p.sortedBatches || []).map((b, idx) => {
    const pos = idx + 1;
    return { batch_id: b.id, amount: pos === 1 ? perBatchFee : Math.round(perBatchFee * (1 - getBatchDiscount(pos))) };
  });
  const totalBatchFee = allocations.length > 0 ? allocations.reduce((s, a) => s + a.amount, 0) : perBatchFee * p.batchCount;
  const subtotal = totalBatchFee;
  const gst = Math.round(subtotal * effGst);
  const batchTotalWithGst = subtotal + gst;
  const roundedBatchTotal = getFixedBatchTotal(planKey, p.batchCount) ?? roundToNearest100(batchTotalWithGst);
  const total = Math.max(0, roundedBatchTotal + regFee - p.dropInAmount);
  return { subtotal, gst, regFee, total, applyRegFee, isLateRenewal, perBatchFee, planKey };
}

export function computeAddBatchBreakdown(p: {
  existingBatches: { batch_id: number; style_base: string; coveredCycleIds: number[] }[];
  newBatches: BatchLite[]; plan: SubPlan; planCycles: PlanCycle[]; startCycleIndex: number; dropInAmount?: number;
}) {
  const r = p.plan.total_regular_cycles ?? 0;
  const g = p.plan.total_grid_cycles ?? 0;
  const fixedTotal = PLAN_FIXED_TOTALS[getPlanKey(r, g)];
  const fullPerBatch = fixedTotal !== undefined ? Math.round(fixedTotal / (1 + GST_RATE)) : (r * REGULAR_PRICE) + (g * GRID_PRICE);
  const assignment = computeCycleAssignment(p.plan, p.planCycles, p.startCycleIndex);
  if (!assignment) return null;
  const planCycleIds = assignment.matched.map((c) => c.id);
  let totalFee = 0;
  p.existingBatches.forEach((eb, idx) => {
    const disc = getBatchDiscount(idx + 1);
    const covered = new Set(eb.coveredCycleIds);
    const missing = planCycleIds.filter((cid) => !covered.has(cid));
    if (missing.length === 0) return;
    let missingFee = 0;
    for (const cid of missing) {
      const c = p.planCycles.find((x) => x.id === cid);
      if (c) missingFee += c.plan_type === "grid" ? GRID_PRICE : REGULAR_PRICE;
    }
    totalFee += Math.round(missingFee * (1 - disc));
  });
  p.newBatches.forEach((_nb, idx) => {
    const pos = p.existingBatches.length + 1 + idx;
    totalFee += pos === 1 ? fullPerBatch : Math.round(fullPerBatch * (1 - getBatchDiscount(pos)));
  });
  const subtotal = totalFee;
  const gst = Math.round(subtotal * GST_RATE);
  const total = Math.max(0, roundToNearest100(subtotal + gst) - (p.dropInAmount ?? 0));
  return { subtotal, gst, total };
}

export function minutesBetweenTimes(start?: string | null, end?: string | null) {
  if (!start || !end) return 0;
  const [sh, sm] = start.split(":").map(Number);
  const [eh, em] = end.split(":").map(Number);
  if (![sh, sm, eh, em].every(Number.isFinite)) return 0;
  const s = sh * 60 + sm;
  let e = eh * 60 + em;
  if (e < s) e += 24 * 60;
  return e - s;
}
export function getDropInPricingForSession(
  session: { start_time?: string | null; end_time?: string | null } | null | undefined,
  options: { regularTotal?: number; longTotal?: number; gstRate?: number } = {},
) {
  const isLongSlot = minutesBetweenTimes(session?.start_time, session?.end_time) >= DROP_IN_LONG_SLOT_MINUTES;
  const inclusive = isLongSlot ? options.longTotal ?? DEFAULT_LONG_DROP_IN_TOTAL : options.regularTotal ?? DEFAULT_DROP_IN_TOTAL;
  const finalTotal = Math.round(Number(inclusive) || 0);
  const baseAmount = Math.round(finalTotal / (1 + (options.gstRate ?? GST_RATE)));
  return { inclusiveTotal: finalTotal, baseAmount, gst: finalTotal - baseAmount, isLongSlot };
}

export function getDropInAdjustmentAmount(dropIn: { amount?: number | string | null; payment?: { final_amount?: number | string | null; gst?: number | string | null } | null } | null | undefined): number {
  const payment = dropIn?.payment;
  const finalAmount = Number(payment?.final_amount);
  if (Number.isFinite(finalAmount) && finalAmount > 0) return finalAmount;
  const amount = Number(dropIn?.amount) || 0;
  const gst = Number(payment?.gst);
  if (Number.isFinite(gst) && gst > 0) return amount + gst;
  return amount;
}

// ── Order pricing ────────────────────────────────────────────────────

export type OrderKind = "drop_in" | "registration" | "add_batch";

export type OrderPricingInput = {
  kind: OrderKind;
  today: string;
  planCycles: PlanCycle[];
  plan?: SubPlan | null;
  /** Batches being bought (new enrollments). */
  batches: BatchLite[];
  /** All the student's enrollments, newest end_date first (same order the screens use). */
  studentEnrollments: { batch_id: number; end_date: string; style_base?: string | null }[];
  /** Cycle ids already covered per existing batch (add-batch only). */
  coveredCycleIdsByBatch?: Record<number, number[]>;
  /** Start cycle id the order claims (registration / add-batch). */
  startCycleId?: number | null;
  dropInAdjustmentAmount?: number;
  dropInSession?: { start_time?: string | null; end_time?: string | null } | null;
  dropInSettings?: { regularTotal?: number; longTotal?: number };
};

export type OrderPricing = { ok: true; total: number; subtotal: number; gst: number; status?: string } | { ok: false; error: string };

export function priceOrder(input: OrderPricingInput): OrderPricing {
  const dropInAdj = Math.max(0, Number(input.dropInAdjustmentAmount) || 0);
  if (input.kind === "drop_in") {
    if (!input.dropInSession) return { ok: false, error: "Drop-in session not found" };
    const p = getDropInPricingForSession(input.dropInSession, input.dropInSettings || {});
    return { ok: true, total: p.inclusiveTotal, subtotal: p.baseAmount, gst: p.gst };
  }

  if (!input.plan) return { ok: false, error: "Plan not found" };
  if (input.batches.length === 0) return { ok: false, error: "No batches selected" };
  const sorted = sortBatchesByHierarchy(input.batches);

  if (input.kind === "add_batch") {
    const active = input.studentEnrollments.filter((e) => e.end_date >= input.today);
    const existing = active.map((e) => ({
      batch_id: e.batch_id,
      style_base: e.style_base || "",
      coveredCycleIds: input.coveredCycleIdsByBatch?.[e.batch_id] || [],
    }));
    const b = computeAddBatchBreakdown({
      existingBatches: existing,
      newBatches: sorted,
      plan: input.plan,
      planCycles: input.planCycles,
      startCycleIndex: getStartCycleIndex(input.planCycles, input.today),
      dropInAmount: dropInAdj,
    });
    if (!b) return { ok: false, error: "Not enough cycles in the calendar for this plan" };
    return { ok: true, total: b.total, subtotal: b.subtotal, gst: b.gst, status: "ADD" };
  }

  const { status, latestEndDate } = detectStudentStatus(input.studentEnrollments, input.planCycles, input.today);
  const startIdx = input.startCycleId != null ? input.planCycles.findIndex((c) => c.id === Number(input.startCycleId)) : -1;
  if (startIdx < 0) return { ok: false, error: "Start cycle not found" };
  const assignment = computeCycleAssignment(input.plan, input.planCycles, startIdx);
  if (!assignment) return { ok: false, error: "Not enough cycles in the calendar for this plan" };
  const b = computeFeeBreakdown({
    batchCount: sorted.length,
    regularCycles: assignment.regularCount,
    gridCycles: assignment.gridCount,
    detectedStatus: status,
    latestEndDate,
    dropInAmount: dropInAdj,
    sortedBatches: sorted,
    today: input.today,
  });
  return { ok: true, total: b.total, subtotal: b.subtotal, gst: b.gst, status };
}

/**
 * Which business date the server prices on. Live mode: IST today, but a client date one day
 * either side is accepted (midnight edge). Test mode: the client's simulated date is accepted.
 */
export function resolvePricingDate(clientDate: string | null | undefined, testMode: boolean, now = new Date()): string {
  const today = todayIST(now);
  if (!clientDate || !/^\d{4}-\d{2}-\d{2}$/.test(clientDate)) return today;
  if (testMode) return clientDate;
  const diffDays = Math.abs(new Date(clientDate).getTime() - new Date(today).getTime()) / 86400000;
  return diffDays <= 1 ? clientDate : today;
}

/** Paid amount (paise) must cover the server price (rupees). */
export function isUnderpaid(paidPaise: number, expectedRupees: number): boolean {
  return Math.round(Number(paidPaise) || 0) < Math.round((Number(expectedRupees) || 0) * 100);
}
