// Replays CREATE / DROP / ALTER POLICY statements from supabase/migrations in file order and
// returns the final policy set. Used by the Phase 0 tests to check what anon and signed-in
// users can do once every migration on this branch is applied.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export type Policy = {
  table: string;
  name: string;
  cmd: string;
  roles: string[];
  using: string | null;
  check: string | null;
};

export const MIGRATIONS_DIR = path.resolve(__dirname, "../../../supabase/migrations");

function stripComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, "");
}

function normTable(raw: string): string {
  const t = raw.replace(/"/g, "").trim();
  return t.includes(".") ? t : `public.${t}`;
}

/** Read a balanced "( ... )" starting at text[start] === "(". Returns inner text and end index. */
function readParens(text: string, start: number): { inner: string; end: number } {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") {
      depth--;
      if (depth === 0) return { inner: text.slice(start + 1, i).trim(), end: i + 1 };
    }
  }
  throw new Error(`Unbalanced parentheses near: ${text.slice(start, start + 80)}`);
}

function readClause(body: string, keyword: RegExp): string | null {
  const m = keyword.exec(body);
  if (!m) return null;
  const open = body.indexOf("(", m.index + m[0].length - 1);
  return normExpr(readParens(body, open).inner);
}

export function normExpr(expr: string): string {
  return expr.replace(/\s+/g, " ").trim().toLowerCase();
}

export function applySql(policies: Map<string, Policy>, rawSql: string) {
  const sql = stripComments(rawSql);
  const stmt = /(create|drop|alter)\s+policy\s+(if\s+exists\s+)?"([^"]+)"\s+on\s+([\w."]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = stmt.exec(sql))) {
    const verb = m[1].toLowerCase();
    const name = m[3];
    const table = normTable(m[4]);
    const key = `${table}::${name}`;
    const rest = sql.slice(m.index + m[0].length);
    const stop = rest.search(/;|\b(create|drop|alter)\s+policy\b/i);
    const body = stop === -1 ? rest : rest.slice(0, stop);
    if (verb === "drop") {
      policies.delete(key);
      continue;
    }
    if (verb === "create") {
      const cmd = (/\bfor\s+(all|select|insert|update|delete)\b/i.exec(body)?.[1] || "all").toLowerCase();
      const rolesRaw = /\bto\s+([\w,\s]+?)(?=\s+using\b|\s+with\s+check\b|$)/i.exec(body)?.[1];
      const roles = rolesRaw ? rolesRaw.split(",").map((r) => r.trim().toLowerCase()).filter(Boolean) : ["public"];
      policies.set(key, {
        table,
        name,
        cmd,
        roles,
        using: readClause(body, /\busing\s*\(/i),
        check: readClause(body, /\bwith\s+check\s*\(/i),
      });
      continue;
    }
    // alter
    const existing = policies.get(key);
    if (!existing) throw new Error(`ALTER POLICY on missing policy ${key}`);
    const using = readClause(body, /\busing\s*\(/i);
    const check = readClause(body, /\bwith\s+check\s*\(/i);
    policies.set(key, { ...existing, using: using ?? existing.using, check: check ?? existing.check });
  }
}

export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
}

export function loadPolicies(opts: { upTo?: string; exclude?: string[] } = {}): Map<string, Policy> {
  const policies = new Map<string, Policy>();
  for (const file of migrationFiles()) {
    if (opts.upTo && file > opts.upTo) break;
    if (opts.exclude?.includes(file)) continue;
    applySql(policies, readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
  }
  return policies;
}

/** Policies that let a role through with a bare `true` (no condition). */
export function openPolicies(policies: Map<string, Policy>, role: string): Policy[] {
  return Array.from(policies.values()).filter(
    (p) => p.roles.includes(role) && (p.using === "true" || p.check === "true"),
  );
}

export function allows(policies: Map<string, Policy>, role: string, table: string, cmd: string): Policy[] {
  const t = normTable(table);
  return Array.from(policies.values()).filter(
    (p) => p.table === t && (p.roles.includes(role) || p.roles.includes("public")) && (p.cmd === cmd || p.cmd === "all"),
  );
}
