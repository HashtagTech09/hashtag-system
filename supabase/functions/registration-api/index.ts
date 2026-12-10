import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { issueOtp, verifyOtpAndIssueSession } from "../_shared/otpStore.ts";
import { authorizeStudentAccess, getParentSession, getStaffCaller } from "../_shared/access.ts";
import { publicStudent, publicUser } from "../_shared/parentLookup.ts";
import { normalizePhone10 } from "../_shared/otp.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// ── IST helpers ──────────────────────────────────────────────────────
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
function nowIST(): Date {
  const now = new Date();
  return new Date(now.getTime() + now.getTimezoneOffset() * 60000 + IST_OFFSET_MS);
}
function todayIST(): string {
  const ist = nowIST();
  return `${ist.getFullYear()}-${String(ist.getMonth() + 1).padStart(2, "0")}-${String(ist.getDate()).padStart(2, "0")}`;
}

// ── Fee / enrollment logic (ported from src/lib) ─────────────────────
const REGULAR_PRICE = 3200;
const GRID_PRICE = 7667;
const PLAN_FIXED_TOTALS: Record<string, number> = { "5R1G": 26500, "10R2G": 50000 };
const PLAN_BATCH_FIXED_TOTALS: Record<string, Record<number, number>> = {
  "2R1G": { 2: 30800, 3: 44700 },
};

// ── Settings loader (cached across warm invocations) ─────────────────
let CACHED_SETTINGS: { orgId: number; regFee: number; dropInFee: number; gstRate: number } | null = null;
async function loadSettings(supabase: any) {
  if (CACHED_SETTINGS) return CACHED_SETTINGS;
  const { data } = await supabase.from("system_settings").select("key, value");
  const map: Record<string, string> = {};
  (data || []).forEach((r: any) => { map[r.key] = r.value; });
  CACHED_SETTINGS = {
    orgId: Number(map.default_organization_id ?? 1),
    regFee: Number(map.registration_fee ?? 590),
    dropInFee: Number(map.drop_in_fee ?? 500),
    gstRate: Number(map.gst_percent ?? 18) / 100,
  };
  return CACHED_SETTINGS;
}
const STYLE_HIERARCHY: Record<string, number> = { Jazz: 1, Ballet: 2, Modern: 3, "Hip Hop": 4, Heels: 5 };

function getStylePriority(s: string) { return STYLE_HIERARCHY[s] ?? 99; }
function sortBatchesByHierarchy<T extends { style_base?: string | null }>(batches: T[]): T[] {
  return [...batches].sort((a, b) => getStylePriority(a.style_base || "") - getStylePriority(b.style_base || ""));
}
function getBatchDiscount(pos: number) {
  if (pos <= 1) return 0;
  const t: Record<number, number> = { 2: 0.12, 3: 0.13, 4: 0.14 };
  return t[pos] ?? 0.15;
}
const normalize = (value?: string | null) => (value || "").trim().toLowerCase();
function isOpenEntryLevel(level?: string | null) {
  const normalized = normalize(level);
  return !normalized || normalized === "kids" || normalized === "level 1" || normalized === "kids level 1";
}
function promotionUnlocksBatch(batch: any, promotion: any) {
  if (promotion.status !== "approved") return false;
  if (promotion.target_batch_id && promotion.target_batch_id === batch.id) return true;
  return normalize(promotion.style_base) === normalize(batch.style_base)
    && normalize(promotion.to_level) === normalize(batch.level);
}
async function assertPromotionAccess(supabase: any, studentId: number, batches: any[]) {
  const locked = (batches || []).filter((batch: any) => Boolean(batch.promotion_required) || !isOpenEntryLevel(batch.level));
  if (locked.length === 0) return;
  const [{ data: promotions }, { data: enrollments }] = await Promise.all([
    supabase.from("student_promotions").select("style_base, to_level, target_batch_id, status").eq("student_id", studentId).eq("status", "approved"),
    supabase.from("enrollments").select("batch_id, batches(style_base, level)").eq("student_id", studentId),
  ]);
  const hasExistingAccess = (batch: any) => (enrollments || []).some((enrollment: any) => (
    enrollment.batch_id === batch.id
    || (normalize(enrollment.batches?.style_base) === normalize(batch.style_base)
      && normalize(enrollment.batches?.level) === normalize(batch.level))
  ));
  const unauthorized = locked.filter((batch: any) => (
    !hasExistingAccess(batch)
    && !(promotions || []).some((promotion: any) => promotionUnlocksBatch(batch, promotion))
  ));
  if (unauthorized.length > 0) throw new Error(`Promotion approval is required for: ${unauthorized.map((batch: any) => batch.name).join(", ")}`);
}
function roundToNearest100(n: number) { return Math.round(n / 100) * 100; }
function getPlanKey(r: number, g: number) { return `${r}R${g}G`; }
function getFixedBatchTotal(planKey: string, batchCount: number) {
  return PLAN_BATCH_FIXED_TOTALS[planKey]?.[batchCount] ?? null;
}
function getCycleForDate(cycles: PlanCycle[], date: string): PlanCycle | null {
  return cycles.find(c => c.start_date <= date && (c.end_date || "2099-12-31") >= date) || null;
}
function addDays(date: string, days: number) {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d.toISOString().split("T")[0];
}

interface PlanCycle { id: number; name: string; start_date: string; end_date: string | null; plan_type: string; is_active: boolean; grace_days: number; registration_deadline: string | null; }
interface SubPlan { id: number; name: string; total_cycles: number; total_regular_cycles: number; total_grid_cycles: number; is_active: boolean; }

function getRegistrationDeadline(cycle: Pick<PlanCycle, "registration_deadline" | "start_date" | "grace_days">) {
  return cycle.registration_deadline || addDays(cycle.start_date, cycle.grace_days || 14);
}

function getStartCycleIndex(cycles: PlanCycle[]) {
  const today = todayIST();
  const openIdx = cycles.findIndex(c => {
    if (today > getRegistrationDeadline(c)) return false;
    return (c.end_date || "2099-12-31") >= today;
  });
  if (openIdx !== -1) return openIdx;
  const futureIdx = cycles.findIndex(c => c.start_date > today);
  return futureIdx !== -1 ? futureIdx : 0;
}

function getRenewalStartCycleIndex(cycles: PlanCycle[], latestEndDate: string | null) {
  const openStartIdx = getStartCycleIndex(cycles);
  if (!latestEndDate) return openStartIdx;

  const latestCycleIdx = cycles.findIndex(c => c.start_date <= latestEndDate && (c.end_date || "2099-12-31") >= latestEndDate);
  if (latestCycleIdx === -1) return openStartIdx;

  const nextAfterLatestIdx = latestCycleIdx + 1;
  if (nextAfterLatestIdx >= cycles.length) return cycles.length;
  return Math.max(openStartIdx, nextAfterLatestIdx);
}

function isPlanValid(plan: SubPlan, cycles: PlanCycle[], startIdx: number) {
  let nr = plan.total_regular_cycles ?? 0, ng = plan.total_grid_cycles ?? 0;
  if (nr + ng === 0) return false;
  let i = startIdx;
  while ((nr > 0 || ng > 0) && i < cycles.length) {
    const c = cycles[i];
    if (c.plan_type === "regular" && nr > 0) nr--;
    else if (c.plan_type === "grid" && ng > 0) ng--;
    else { i++; continue; }
    i++;
  }
  return nr === 0 && ng === 0;
}

function computeCycleAssignment(plan: SubPlan, cycles: PlanCycle[], startIdx: number) {
  let nr = plan.total_regular_cycles ?? 0, ng = plan.total_grid_cycles ?? 0;
  const total = nr + ng;
  const matched: PlanCycle[] = [];
  let i = startIdx;
  while ((nr > 0 || ng > 0) && i < cycles.length) {
    const c = cycles[i];
    if (c.plan_type === "regular" && nr > 0) { matched.push(c); nr--; }
    else if (c.plan_type === "grid" && ng > 0) { matched.push(c); ng--; }
    else { i++; continue; }
    i++;
  }
  if (matched.length !== total) return null;
  return {
    startCycle: matched[0], endCycle: matched[matched.length - 1],
    regularCount: matched.filter(c => c.plan_type === "regular").length,
    gridCount: matched.filter(c => c.plan_type === "grid").length,
    matched,
  };
}

function isRenewalAcrossGridGap(latestEndDate: string, cycles: PlanCycle[], today: string) {
  const latestCycle = getCycleForDate(cycles, latestEndDate);
  const targetCycle = getCycleForDate(cycles, today) || cycles[getStartCycleIndex(cycles)];
  if (!latestCycle || !targetCycle) return false;
  const latestIdx = cycles.findIndex(c => c.id === latestCycle.id);
  const targetIdx = cycles.findIndex(c => c.id === targetCycle.id);
  if (latestIdx === -1 || targetIdx === -1 || targetIdx <= latestIdx) return false;
  const skippedCycles = cycles.slice(latestIdx + 1, targetIdx);
  if (!skippedCycles.every(c => c.plan_type === "grid")) return false;
  if (targetCycle.plan_type === "grid") return true;
  if (targetCycle.plan_type !== "regular") return false;
  const renewalUntil = getRegistrationDeadline(targetCycle);
  return today <= renewalUntil;
}

function detectStudentStatus(enrollments: { end_date: string }[], cycles: PlanCycle[]) {
  if (!enrollments?.length) return { status: "NEW", latestEndDate: null };
  const latest = enrollments[0].end_date;
  const today = todayIST();
  if (latest >= today) return { status: "REN", latestEndDate: latest };
  if (isRenewalAcrossGridGap(latest, cycles, today)) return { status: "REN", latestEndDate: latest };
  const activeCycle = cycles.find(c => c.is_active);
  const graceDays = activeCycle?.grace_days || 14;
  const d = new Date(latest);
  d.setDate(d.getDate() + graceDays);
  if (today <= d.toISOString().split("T")[0]) return { status: "REN", latestEndDate: latest };
  return { status: "REV", latestEndDate: latest };
}

function getPreviousBatchIds(
  enrollments: { end_date: string; batch_id?: number | null }[],
  latestEndDate: string | null,
) {
  if (!latestEndDate) return [];
  return enrollments
    .filter((enrollment) => enrollment.end_date === latestEndDate && enrollment.batch_id)
    .map((enrollment) => enrollment.batch_id as number);
}

function getPreviousBatchIdForEnrollment(
  status: string,
  batchId: number,
  previousBatchIds: number[],
) {
  if (status !== "REN" && status !== "REV") return null;
  if (previousBatchIds.includes(batchId)) return batchId;
  return previousBatchIds[0] ?? null;
}

function computeFeeBreakdown(params: {
  batchCount: number; regularCycles: number; gridCycles: number;
  detectedStatus: string; latestEndDate: string | null; dropInAmount: number;
  sortedBatches?: { id: number; name: string; style_base?: string | null }[];
  regFee: number; gstRate: number;
}) {
  const { batchCount, regularCycles, gridCycles, detectedStatus, latestEndDate, dropInAmount, sortedBatches, regFee: regFeeVal, gstRate } = params;
  const planKey = getPlanKey(regularCycles, gridCycles);
  const fixedTotal = PLAN_FIXED_TOTALS[planKey];
  const isFixedPricePlan = fixedTotal !== undefined;
  const isLongTermPlan = regularCycles + gridCycles >= 6;
  const today = todayIST();
  const isLateRenewal = detectedStatus === "REN" && latestEndDate ? today > latestEndDate : false;
  const feeWouldApply = detectedStatus === "NEW" || detectedStatus === "REV" || isLateRenewal;
  let applyRegFee = feeWouldApply;
  if (isLongTermPlan) applyRegFee = false;
  const regFee = applyRegFee ? regFeeVal : 0;
  const registrationFeeDiscounted = isLongTermPlan
    ? feeWouldApply || detectedStatus === "REN"
    : detectedStatus === "REN" && !!latestEndDate && today <= latestEndDate;
  const registrationFeeDiscountLabel = registrationFeeDiscounted
    ? isLongTermPlan
      ? "Registration fee discounted for 6-month/yearly plan"
      : "Registration fee discounted during renewal period"
    : null;
  let perBatchFee: number;
  if (isFixedPricePlan) { perBatchFee = Math.round(fixedTotal / (1 + gstRate)); }
  else { perBatchFee = (regularCycles * REGULAR_PRICE) + (gridCycles * GRID_PRICE); }
  const batchAllocations = (sortedBatches || []).map((b, idx) => {
    const disc = getBatchDiscount(idx + 1);
    const amount = idx === 0 ? perBatchFee : Math.round(perBatchFee * (1 - disc));
    return { batch_id: b.id, batch_name: b.name, style_base: b.style_base || "", is_primary: idx === 0, amount, discountPct: disc };
  });
  const totalBatchFee = batchAllocations.length > 0 ? batchAllocations.reduce((s, a) => s + a.amount, 0) : perBatchFee * batchCount;
  const discountAmount = (perBatchFee * batchCount) - totalBatchFee;
  const subtotal = totalBatchFee;
  const gst = Math.round(subtotal * gstRate);
  const batchTotalWithGst = subtotal + gst;
  const fixedBatchTotal = getFixedBatchTotal(planKey, batchCount);
  const roundedBatchTotal = fixedBatchTotal ?? roundToNearest100(batchTotalWithGst);
  const roundingAdjustment = roundedBatchTotal - batchTotalWithGst;
  const total = Math.max(0, roundedBatchTotal + regFee - dropInAmount);
  return {
    batchCount,
    perBatchFee,
    discountAmount,
    totalBatchFee,
    regFee,
    dropInAdj: dropInAmount,
    subtotal,
    gst,
    batchTotalWithGst,
    roundedBatchTotal,
    roundingAdjustment,
    total,
    applyRegFee,
    registrationFeeDiscounted,
    registrationFeeDiscountedAmount: registrationFeeDiscounted ? regFeeVal : 0,
    registrationFeeDiscountLabel,
    isLateRenewal,
    isFixedPricePlan,
    planKey,
    batchAllocations,
  };
}

function allocateCollectedAmount<T extends { allocated_amount: number; is_primary?: boolean }>(allocations: T[], collectedAmount?: number): T[] {
  if (!allocations.length || collectedAmount === undefined || collectedAmount === null) return allocations;
  const totalCollected = Math.round(Number(collectedAmount) || 0);
  if (totalCollected <= 0) return allocations;
  const baseTotal = allocations.reduce((sum, allocation) => sum + Number(allocation.allocated_amount || 0), 0);
  if (baseTotal <= 0) {
    const equalShare = Math.floor(totalCollected / allocations.length);
    const remainder = totalCollected - (equalShare * allocations.length);
    return allocations.map((allocation, idx) => ({ ...allocation, allocated_amount: equalShare + (idx === 0 ? remainder : 0) }));
  }
  const scaled = allocations.map((allocation) => ({
    ...allocation,
    allocated_amount: Math.round((Number(allocation.allocated_amount || 0) / baseTotal) * totalCollected),
  }));
  const scaledTotal = scaled.reduce((sum, allocation) => sum + allocation.allocated_amount, 0);
  const roundingDiff = totalCollected - scaledTotal;
  if (roundingDiff !== 0) {
    const primaryIndex = Math.max(0, scaled.findIndex((allocation) => allocation.is_primary));
    scaled[primaryIndex] = { ...scaled[primaryIndex], allocated_amount: scaled[primaryIndex].allocated_amount + roundingDiff };
  }
  return scaled;
}

function computePaymentAllocations(sortedBatches: { id: number; studio_id: number | null }[], perBatchFee: number, discountPct: number, collectedAmount?: number) {
  if (!sortedBatches.length) return [];
  const baseAllocations = sortedBatches.map((b, idx) => {
    const effectiveDiscount = idx === 0 ? 0 : (discountPct > 0 ? discountPct : getBatchDiscount(idx + 1));
    return {
      batch_id: b.id,
      studio_id: b.studio_id,
      allocated_amount: Math.round(perBatchFee * (1 - effectiveDiscount)),
      is_primary: idx === 0,
    };
  });
  return allocateCollectedAmount(baseAllocations, collectedAmount);
}

async function getCashApprovalRecipients(supabase: any, orgId: number, batchIds: number[]) {
  const { data: batchRows } = await supabase
    .from("batches")
    .select("id, instructor_id, instructor_2_id, studios(dreamcatcher_id, wingperson_id)")
    .in("id", batchIds);

  const recipientIds = new Set<number>();
  (batchRows || []).forEach((batch: any) => {
    [batch.instructor_id, batch.instructor_2_id, batch.studios?.dreamcatcher_id, batch.studios?.wingperson_id]
      .filter(Boolean)
      .forEach((id: number) => recipientIds.add(id));
  });

  if (recipientIds.size === 0) {
    const { data: managerRoles } = await supabase
      .from("user_roles")
      .select("user_id, roles!inner(name)")
      .eq("organization_id", orgId)
      .eq("roles.name", "manager");
    (managerRoles || []).forEach((row: any) => recipientIds.add(row.user_id));
  }

  if (recipientIds.size === 0) return [];
  const { data: users } = await supabase
    .from("users")
    .select("id, name, email")
    .in("id", Array.from(recipientIds));

  const byEmail = new Map<string, any>();
  (users || []).forEach((user: any) => {
    if (user.email) byEmail.set(String(user.email).toLowerCase(), user);
  });
  return Array.from(byEmail.values());
}

// ── Main handler ─────────────────────────────────────────────────────
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const { action, payload } = await req.json();
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseKey);
    const settings = await loadSettings(supabase);
    const orgId = settings.orgId;

    // ── GET-CATALOG ──────────────────────────────────────────────
    if (action === "get-catalog") {
      const [studios, batches, cycles, plans, planCycleLinks, allSettings] = await Promise.all([
        supabase.from("studios").select("*").eq("organization_id", orgId),
        supabase.from("batches").select("*").eq("organization_id", orgId),
        supabase.from("plan_cycles").select("*").eq("organization_id", orgId).order("start_date"),
        supabase.from("subscription_plans").select("*").eq("organization_id", orgId).eq("is_active", true).order("id"),
        supabase.from("subscription_plan_cycles").select("*"),
        supabase.from("system_settings").select("key, value").eq("organization_id", orgId),
      ]);
      return json({
        studios: studios.data, batches: batches.data,
        plan_cycles: cycles.data, subscription_plans: plans.data,
        subscription_plan_cycles: planCycleLinks.data,
        settings: allSettings.data,
      });
    }

    // ── SEND-OTP ─────────────────────────────────────────────────
    // Phase 0 gap 3: hashed OTP; echoed only in test mode for OTP_TEST_PHONES.
    if (action === "send-otp") {
      const { data: testSetting } = await supabase.from("system_settings").select("value").eq("organization_id", orgId).eq("key", "test_mode").maybeSingle();
      const result = await issueOtp(supabase, payload?.phone, {
        orgId,
        testMode: testSetting?.value === "true",
        env: (n) => Deno.env.get(n),
        send: async (phone10, otp) => {
          const interaktKey = Deno.env.get("INTERAKT_API_KEY");
          if (!interaktKey) return { ok: false, error: "INTERAKT_API_KEY not configured" };
          const res = await fetch("https://api.interakt.ai/v1/public/message/", {
            method: "POST",
            headers: { Authorization: `Basic ${interaktKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({ countryCode: "+91", phoneNumber: phone10, callbackData: "otp", type: "Template", template: { name: "login_otp", languageCode: "en", bodyValues: [otp] } }),
          });
          const body = await res.text();
          return res.ok ? { ok: true } : { ok: false, error: body };
        },
      });
      if (!result.success) return json({ success: false, error: result.error }, result.status ?? 200);
      return json(result);
    }

    // ── VERIFY-OTP ───────────────────────────────────────────────
    if (action === "verify-otp") {
      const { phone, otp } = payload || {};
      if (!phone || !otp) return json({ error: "phone and otp required" }, 400);
      const verified = await verifyOtpAndIssueSession(supabase, phone, otp, (n) => Deno.env.get(n));
      if (!verified.success) return json({ success: false, error: verified.error });

      const { data: users } = await supabase.from("users").select("id").eq("organization_id", orgId).ilike("phone", `%${verified.phone}`);
      let student = null;
      let user = null;
      if (users?.length) {
        const { data: students } = await supabase.from("students").select("*, users(*)").eq("user_id", users[0].id);
        if (students?.length) { student = publicStudent(students[0]); user = publicUser(students[0].users); }
      }
      return json({ success: true, student, user, parent_token: verified.parent_token });
    }

    // ── CREATE-STUDENT ───────────────────────────────────────────
    if (action === "create-student") {
      const { name } = payload || {};
      let { phone } = payload || {};
      if (!name?.trim()) return json({ error: "Name required" }, 400);
      // Gap 3: a verified OTP session (or staff) is required; a parent can only create on their own phone.
      const session = await getParentSession(payload?.parent_token, (n) => Deno.env.get(n));
      if (session) {
        phone = session.phone;
      } else if (!(await getStaffCaller(supabase, req))) {
        return json({ error: "Verify your phone with the WhatsApp OTP first" }, 401);
      }
      phone = normalizePhone10(phone);
      if (phone.length !== 10) return json({ error: "Phone required" }, 400);

      // Check existing
      const { data: existing } = await supabase.from("users").select("id").eq("organization_id", orgId).ilike("phone", `%${phone.slice(-10)}`);
      if (existing?.length) {
        const { data: students } = await supabase.from("students").select("*, users(*)").eq("user_id", existing[0].id);
        if (students?.length) return json({ student: publicStudent(students[0]), user: publicUser(students[0].users), existing: true });
      }

      const { data: newUser, error: ue } = await supabase.from("users").insert({ organization_id: orgId, name: name.trim(), phone }).select().single();
      if (ue) return json({ error: ue.message }, 500);
      const { data: newStudent, error: se } = await supabase.from("students").insert({ organization_id: orgId, name: name.trim(), phone, user_id: newUser.id }).select().single();
      if (se) return json({ error: se.message }, 500);
      return json({ student: newStudent, user: newUser, existing: false });
    }

    // ── COMPUTE-FEES ─────────────────────────────────────────────
    if (action === "compute-fees") {
      const { student_id, batch_ids, plan_id } = payload || {};
      if (!batch_ids?.length || !plan_id) return json({ error: "batch_ids and plan_id required" }, 400);

      const [cycleRes, planRes, batchRes] = await Promise.all([
        supabase.from("plan_cycles").select("*").eq("organization_id", orgId).order("start_date"),
        supabase.from("subscription_plans").select("*").eq("id", plan_id).single(),
        supabase.from("batches").select("*").eq("organization_id", orgId).in("id", batch_ids),
      ]);
      const cycles = (cycleRes.data || []) as PlanCycle[];
      const plan = planRes.data as SubPlan;
      const batches = batchRes.data || [];
      if (!plan) return json({ error: "Plan not found" }, 404);

      let detectedStatus = "NEW";
      let latestEndDate: string | null = null;
      if (student_id) {
        const { data: enrollments } = await supabase.from("enrollments").select("end_date").eq("student_id", student_id).order("end_date", { ascending: false });
        const result = detectStudentStatus(enrollments || [], cycles);
        detectedStatus = result.status;
        latestEndDate = result.latestEndDate;
      }

      const startIdx = detectedStatus === "REN" ? getRenewalStartCycleIndex(cycles, latestEndDate) : getStartCycleIndex(cycles);
      if (!isPlanValid(plan, cycles, startIdx)) return json({ error: "Plan not valid for current cycles" }, 400);
      const assignment = computeCycleAssignment(plan, cycles, startIdx);
      if (!assignment) return json({ error: "Could not assign cycles" }, 400);

      const sortedBatches = sortBatchesByHierarchy(batches);
      const breakdown = computeFeeBreakdown({
        batchCount: batch_ids.length,
        regularCycles: assignment.regularCount,
        gridCycles: assignment.gridCount,
        detectedStatus, latestEndDate, dropInAmount: 0,
        sortedBatches: sortedBatches.map(b => ({ id: b.id, name: b.name, style_base: b.style_base })),
        regFee: settings.regFee, gstRate: settings.gstRate,
      });

      return json({ breakdown, assignment: { startCycle: assignment.startCycle, endCycle: assignment.endCycle, regularCount: assignment.regularCount, gridCount: assignment.gridCount }, detectedStatus });
    }

    // ── ENROLL (cash flow) ───────────────────────────────────────
    if (action === "enroll") {
      const { student_id, batch_ids, plan_id, payment_mode } = payload || {};
      if (!student_id || !batch_ids?.length || !plan_id) return json({ error: "student_id, batch_ids, plan_id required" }, 400);
      const access = await authorizeStudentAccess(supabase, req, payload?.parent_token, Number(student_id), (n) => Deno.env.get(n));
      if (!access.ok) return json({ error: access.error }, access.status);

      const [cycleRes, planRes, batchRes] = await Promise.all([
        supabase.from("plan_cycles").select("*").eq("organization_id", orgId).order("start_date"),
        supabase.from("subscription_plans").select("*").eq("id", plan_id).single(),
        supabase.from("batches").select("*").eq("organization_id", orgId).in("id", batch_ids),
      ]);
      const cycles = (cycleRes.data || []) as PlanCycle[];
      const plan = planRes.data as SubPlan;
      const batches = batchRes.data || [];
      if (!plan) return json({ error: "Plan not found" }, 404);
      await assertPromotionAccess(supabase, Number(student_id), batches);

      const { data: enrollments } = await supabase.from("enrollments").select("end_date, batch_id").eq("student_id", student_id).order("end_date", { ascending: false });
      const { status: detectedStatus, latestEndDate } = detectStudentStatus(enrollments || [], cycles);
      const previousBatchIds = getPreviousBatchIds(enrollments || [], latestEndDate);
      const startIdx = detectedStatus === "REN" ? getRenewalStartCycleIndex(cycles, latestEndDate) : getStartCycleIndex(cycles);
      const assignment = computeCycleAssignment(plan, cycles, startIdx);
      if (!assignment) return json({ error: "Could not assign cycles" }, 400);

      const sortedBatches = sortBatchesByHierarchy(batches);
      const breakdown = computeFeeBreakdown({
        batchCount: batch_ids.length, regularCycles: assignment.regularCount, gridCycles: assignment.gridCount,
        detectedStatus, latestEndDate, dropInAmount: 0,
        sortedBatches: sortedBatches.map(b => ({ id: b.id, name: b.name, style_base: b.style_base })),
        regFee: settings.regFee, gstRate: settings.gstRate,
      });

      const enrollmentRecords = sortedBatches.map((batch: any) => ({
        organization_id: orgId, student_id, batch_id: batch.id,
        status_type: detectedStatus, registration_fee_applied: breakdown.applyRegFee, late_renewal: breakdown.isLateRenewal,
        start_date: assignment.startCycle.start_date, end_date: assignment.endCycle.end_date || assignment.startCycle.start_date,
        subscription_plan_id: plan_id, start_cycle_id: assignment.startCycle.id, end_cycle_id: assignment.endCycle.id,
        previous_batch_id: getPreviousBatchIdForEnrollment(detectedStatus, batch.id, previousBatchIds),
      }));

      const allocations = computePaymentAllocations(
        sortedBatches.map((b: any) => ({ id: b.id, studio_id: b.studio_id })),
        breakdown.perBatchFee, 0, breakdown.total,
      );

      if (payment_mode === "razorpay") {
        // Return data needed for client-side Razorpay checkout
        const { data: student } = await supabase.from("students").select("name, phone").eq("id", student_id).single();
        return json({
          enrollment_data: { enrollments: enrollmentRecords, payment_allocations: allocations },
          breakdown,
          student_name: student?.name || "",
          student_phone: student?.phone || "",
          batch_names: sortedBatches.map((b: any) => b.name).join(", "),
          plan_name: plan.name,
        });
      }

      // Cash flow
      const { data: student } = await supabase.from("students").select("name, phone").eq("id", student_id).single();
      const cashRecipients = await getCashApprovalRecipients(supabase, orgId, batch_ids);
      if (cashRecipients.length === 0) return json({ error: "No manager or instructor email assigned to this batch" }, 400);
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      const primaryApprover = cashRecipients[0];

      const { data: cashReq, error: cashErr } = await supabase.from("cash_payment_requests").insert({
        organization_id: orgId, student_id, staff_user_id: primaryApprover.id,
        amount: breakdown.subtotal, gst: breakdown.gst, final_amount: breakdown.total,
        enrollment_data: { enrollments: enrollmentRecords, payment_allocations: allocations },
        batch_ids,
        expires_at: expiresAt,
        recipient_user_ids: cashRecipients.map((r: any) => r.id),
      }).select().single();
      if (cashErr) return json({ error: cashErr.message }, 500);

      // Send confirmation email to batch managers and instructors.
      const appBaseUrl = Deno.env.get("APP_BASE_URL") || Deno.env.get("SITE_URL") || "https://hashtag-system.vercel.app";
      const confirmUrl = `${appBaseUrl.replace(/\/$/, "")}/confirm-cash?token=${cashReq.token}`;
      await supabase.functions.invoke("send-cash-confirmation", {
        body: {
          recipients: cashRecipients.map((r: any) => ({ email: r.email, name: r.name })),
          student_name: student?.name || "Student", amount: breakdown.total.toLocaleString("en-IN"),
          confirmation_url: confirmUrl, expires_in_minutes: 10,
        },
      });

      return json({ success: true, token: cashReq.token, breakdown });
    }

    return json({ error: `Unknown action: ${action}` }, 400);
  } catch (err: any) {
    return json({ error: err.message }, 500);
  }
});
