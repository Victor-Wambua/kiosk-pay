/**
 * Append-only audit log (triggers in migrations/0001 forbid UPDATE and DELETE). Never write phone numbers, PINs,
 * keys or tokens into `detail`.
 */
export interface AuditEntry {
  shopId: string | null;
  actorId: string | null;
  action: string;
  subject?: string | null;
  detail?: Record<string, unknown>;
  ipHash?: string | null;
}

export function auditStmt(db: D1Database, at: number, e: AuditEntry): D1PreparedStatement {
  return db
    .prepare(
      'INSERT INTO audit_log (shop_id, at, actor_id, action, subject, detail, ip_hash) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(e.shopId, at, e.actorId, e.action, e.subject ?? null, JSON.stringify(e.detail ?? {}), e.ipHash ?? null);
}
