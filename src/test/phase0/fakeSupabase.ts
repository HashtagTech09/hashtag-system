// Minimal in-memory stand-in for the supabase-js client, enough for the Phase 0 shared
// edge-function modules. Rows may carry embedded objects (e.g. students.users) so that
// selects with joins return what the real client would. Each query runs in one step, like a
// single SQL statement, so "update ... where status = 'pending' returning" is atomic.

type Row = Record<string, any>;
type Filter = (row: Row) => boolean;

function parseOrTerms(expr: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of expr) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function compileOr(expr: string): Filter {
  const terms = parseOrTerms(expr).map((t) => t.trim());
  const preds = terms.map((term): Filter => {
    if (term.startsWith("and(") && term.endsWith(")")) {
      const inner = parseOrTerms(term.slice(4, -1)).map((t) => compileOr(t));
      return (row) => inner.every((f) => f(row));
    }
    const [col, op, ...rest] = term.split(".");
    const value = rest.join(".");
    if (op === "eq") return (row) => String(row[col]) === value;
    if (op === "lt") return (row) => row[col] != null && String(row[col]) < value;
    if (op === "is" && value === "null") return (row) => row[col] == null;
    throw new Error(`fake or(): unsupported term ${term}`);
  });
  return (row) => preds.some((p) => p(row));
}

export class FakeSupabase {
  tables: Record<string, Row[]> = {};
  nextId: Record<string, number> = {};
  log: Array<{ table: string; op: string; payload?: any }> = [];
  authUsers: Record<string, { id: string }> = {};
  failInsert: Record<string, string> = {};

  constructor(seed: Record<string, Row[]> = {}) {
    for (const [t, rows] of Object.entries(seed)) {
      this.tables[t] = rows.map((r) => ({ ...r }));
      this.nextId[t] = Math.max(0, ...rows.map((r) => Number(r.id) || 0)) + 1;
    }
  }

  rows(table: string): Row[] {
    return (this.tables[table] ||= []);
  }

  auth = {
    getUser: async (token: string) => {
      const user = this.authUsers[token];
      return user ? { data: { user }, error: null } : { data: { user: null }, error: { message: "invalid token" } };
    },
  };

  from(table: string) {
    return new Query(this, table);
  }
}

class Query implements PromiseLike<any> {
  private filters: Filter[] = [];
  private op: "select" | "insert" | "update" | "delete" = "select";
  private payload: any = null;
  private wantRows = false;
  private orderCol: string | null = null;
  private orderAsc = true;
  private limitN: number | null = null;
  private mode: "many" | "single" | "maybeSingle" = "many";

  constructor(private db: FakeSupabase, private table: string) {}

  select(_cols?: string) {
    if (this.op === "select") this.wantRows = true;
    else this.wantRows = true;
    return this;
  }
  insert(payload: any) { this.op = "insert"; this.payload = payload; return this; }
  update(payload: any) { this.op = "update"; this.payload = payload; return this; }
  delete() { this.op = "delete"; return this; }
  upsert(payload: any) { this.op = "insert"; this.payload = payload; return this; }

  eq(col: string, value: any) {
    if (col.includes(".")) {
      const [rel, field] = col.split(".");
      this.filters.push((r) => r[rel]?.[field] === value);
    } else this.filters.push((r) => r[col] === value || (r[col] != null && value != null && String(r[col]) === String(value) && typeof r[col] !== "boolean"));
    return this;
  }
  neq(col: string, value: any) { this.filters.push((r) => r[col] !== value); return this; }
  in(col: string, values: any[]) { this.filters.push((r) => values.map(String).includes(String(r[col]))); return this; }
  lt(col: string, value: any) { this.filters.push((r) => r[col] != null && r[col] < value); return this; }
  gte(col: string, value: any) { this.filters.push((r) => r[col] != null && r[col] >= value); return this; }
  gt(col: string, value: any) { this.filters.push((r) => r[col] != null && r[col] > value); return this; }
  ilike(col: string, pattern: string) {
    const suffix = pattern.replace(/^%/, "");
    this.filters.push((r) => String(r[col] ?? "").toLowerCase().endsWith(suffix.toLowerCase()));
    return this;
  }
  or(expr: string) { this.filters.push(compileOr(expr)); return this; }
  order(col: string, opts: { ascending?: boolean } = {}) { this.orderCol = col; this.orderAsc = opts.ascending !== false; return this; }
  limit(n: number) { this.limitN = n; return this; }
  single() { this.mode = "single"; return this.run(); }
  maybeSingle() { this.mode = "maybeSingle"; return this.run(); }

  then<T1 = any, T2 = never>(onFulfilled?: ((value: any) => T1 | PromiseLike<T1>) | null, onRejected?: ((reason: any) => T2 | PromiseLike<T2>) | null): PromiseLike<T1 | T2> {
    return this.run().then(onFulfilled, onRejected);
  }

  private matches(): Row[] {
    return this.db.rows(this.table).filter((r) => this.filters.every((f) => f(r)));
  }

  private shape(rows: Row[]) {
    let out = rows;
    if (this.orderCol) {
      const c = this.orderCol;
      out = [...out].sort((a, b) => (a[c] < b[c] ? -1 : a[c] > b[c] ? 1 : 0) * (this.orderAsc ? 1 : -1));
    }
    if (this.limitN != null) out = out.slice(0, this.limitN);
    const copies = out.map((r) => ({ ...r }));
    if (this.mode === "single") {
      return copies.length === 1 ? { data: copies[0], error: null } : { data: null, error: { message: `expected 1 row, got ${copies.length}` } };
    }
    if (this.mode === "maybeSingle") {
      return copies.length > 1 ? { data: null, error: { message: "multiple rows" } } : { data: copies[0] ?? null, error: null };
    }
    return { data: copies, error: null };
  }

  private async run(): Promise<any> {
    await Promise.resolve(); // let concurrent callers interleave between statements
    const db = this.db;
    if (this.op === "select") return this.shape(this.matches());

    if (this.op === "insert") {
      if (db.failInsert[this.table]) return { data: null, error: { message: db.failInsert[this.table] } };
      const list = Array.isArray(this.payload) ? this.payload : [this.payload];
      const created = list.map((p: Row) => {
        const row: Row = { ...p };
        if (row.id == null) row.id = (db.nextId[this.table] = (db.nextId[this.table] || 1) + 1) - 1;
        row.created_at ??= new Date().toISOString();
        if (this.table === "whatsapp_otp") row.verified ??= false;
        if (this.table === "cash_payment_requests") {
          row.token ??= `tok-${row.id}`;
          row.status ??= "pending";
        }
        db.rows(this.table).push(row);
        return row;
      });
      db.log.push({ table: this.table, op: "insert", payload: list });
      if (!this.wantRows) return { data: null, error: null };
      this.filters = [(r) => created.includes(r)];
      return this.shape(created);
    }

    if (this.op === "update") {
      const hit = this.matches();
      hit.forEach((r) => Object.assign(r, this.payload));
      db.log.push({ table: this.table, op: "update", payload: { set: this.payload, count: hit.length } });
      if (!this.wantRows) return { data: null, error: null };
      return this.shape(hit);
    }

    const hit = this.matches();
    db.tables[this.table] = db.rows(this.table).filter((r) => !hit.includes(r));
    db.log.push({ table: this.table, op: "delete", payload: { count: hit.length } });
    return { data: null, error: null };
  }
}

export function fakeRequest(bearer?: string): Request {
  const headers = new Headers();
  if (bearer) headers.set("Authorization", `Bearer ${bearer}`);
  return new Request("https://example.test/fn", { method: "POST", headers });
}

export const fakeJwt = (sub: string) => `h.${sub}.s`;
