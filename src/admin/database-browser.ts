import type pg from 'pg';
import { requireNickname } from '../domain.js';
import { BizError } from '../errors.js';
import { AdminHttpError } from './errors.js';

type TableKind = 'table' | 'partitioned_table' | 'view' | 'materialized_view';

export interface CatalogColumn {
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string | null;
  generated: boolean;
}

export interface CatalogTable {
  name: string;
  kind: TableKind;
  estimatedRows: number;
  totalBytes: number | null;
  primaryKey: string[];
  columns: CatalogColumn[];
  writableFields: string[];
  canUpdate: boolean;
}

export interface RowFilter {
  column: string;
  op: 'eq' | 'neq' | 'contains' | 'startsWith' | 'gt' | 'gte' | 'lt' | 'lte' | 'isNull' | 'notNull';
  value?: string;
}

export interface TableQueryInput {
  pageSize: number;
  offset: number;
  sort?: { column: string; direction: 'asc' | 'desc' };
  filters: RowFilter[];
}

export interface TableRow {
  values: Record<string, unknown>;
  version: string | null;
}

export interface TableQueryResult {
  table: string;
  columns: CatalogColumn[];
  primaryKey: string[];
  rows: TableRow[];
  pageSize: number;
  offset: number;
  hasMore: boolean;
  estimatedRows: number;
}

export interface UserUpdateInput {
  pk: { id: string };
  version: string;
  changes: Record<string, unknown>;
}

export interface AuditEntry {
  id: string;
  occurredAt: string;
  actor: string;
  action: string;
  tableName: string;
  rowKey: unknown;
  changedColumns: string[];
}

const WRITABLE_FIELDS: Record<string, readonly string[]> = {
  users: ['nickname', 'province', 'city'],
};
const MAX_FILTERS = 8;
const MAX_VALUE_LENGTH = 1000;
const MAX_OFFSET = 10_000;

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function kindOf(relkind: string): TableKind {
  if (relkind === 'p') return 'partitioned_table';
  if (relkind === 'v') return 'view';
  if (relkind === 'm') return 'materialized_view';
  return 'table';
}

function numberOrZero(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function serializeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) {
    return { type: 'binary', bytes: value.length, preview: value.subarray(0, 16).toString('hex') };
  }
  if (typeof value === 'bigint') return value.toString();
  return value;
}

function escapeLike(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function normalizeError(error: unknown): never {
  if (error instanceof AdminHttpError) throw error;
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined;
  if (code === '57014') {
    throw new AdminHttpError(504, 'QUERY_TIMEOUT', '数据库查询超时，请缩小查询范围');
  }
  if (typeof code === 'string' && code.startsWith('22')) {
    throw new AdminHttpError(422, 'INVALID_VALUE', '查询值的数据类型不正确');
  }
  if (typeof code === 'string' && code.startsWith('23')) {
    throw new AdminHttpError(409, 'CONSTRAINT_FAILED', '修改违反数据库约束');
  }
  throw error;
}

export class DatabaseBrowser {
  private readonly pool: pg.Pool;
  private readonly dbWrites: boolean;
  private cache: { loadedAt: number; tables: CatalogTable[] } | null = null;

  constructor(pool: pg.Pool, dbWrites: boolean) {
    this.pool = pool;
    this.dbWrites = dbWrites;
  }

  async listTables(): Promise<CatalogTable[]> {
    if (this.cache && Date.now() - this.cache.loadedAt < 15_000) return this.cache.tables;
    const tables = await this.loadCatalog();
    this.cache = { loadedAt: Date.now(), tables };
    return tables;
  }

  private async loadCatalog(): Promise<CatalogTable[]> {
    const tableRes = await this.pool.query<{
      relname: string;
      relkind: string;
      estimated_rows: number;
      total_bytes: string | null;
    }>(`
      SELECT c.relname,
             c.relkind,
             GREATEST(c.reltuples, 0)::float8 AS estimated_rows,
             CASE WHEN c.relkind IN ('r', 'p')
                  THEN pg_total_relation_size(c.oid)
                  ELSE NULL
             END AS total_bytes
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'desk' AND c.relkind IN ('r', 'p', 'v', 'm')
      ORDER BY c.relname
    `);

    const columnRes = await this.pool.query<{
      relname: string;
      attname: string;
      data_type: string;
      nullable: boolean;
      default_value: string | null;
      generated: boolean;
    }>(`
      SELECT c.relname,
             a.attname,
             format_type(a.atttypid, a.atttypmod) AS data_type,
             NOT a.attnotnull AS nullable,
             pg_get_expr(d.adbin, d.adrelid) AS default_value,
             (a.attgenerated <> '' OR a.attidentity <> '') AS generated
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE n.nspname = 'desk'
        AND c.relkind IN ('r', 'p', 'v', 'm')
        AND a.attnum > 0
        AND NOT a.attisdropped
      ORDER BY c.relname, a.attnum
    `);

    const pkRes = await this.pool.query<{ relname: string; attname: string }>(`
      SELECT c.relname, a.attname
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY (con.conkey)
      WHERE n.nspname = 'desk' AND con.contype = 'p'
      ORDER BY c.relname, array_position(con.conkey, a.attnum)
    `);

    const columnsByTable = new Map<string, CatalogColumn[]>();
    for (const row of columnRes.rows) {
      const list = columnsByTable.get(row.relname) ?? [];
      list.push({
        name: row.attname,
        dataType: row.data_type,
        nullable: row.nullable,
        defaultValue: row.default_value,
        generated: row.generated,
      });
      columnsByTable.set(row.relname, list);
    }
    const pkByTable = new Map<string, string[]>();
    for (const row of pkRes.rows) {
      const list = pkByTable.get(row.relname) ?? [];
      list.push(row.attname);
      pkByTable.set(row.relname, list);
    }

    return tableRes.rows.map((row) => {
      const kind = kindOf(row.relkind);
      const columns = columnsByTable.get(row.relname) ?? [];
      const primaryKey = pkByTable.get(row.relname) ?? [];
      const columnNames = new Set(columns.map((column) => column.name));
      const writableFields = (WRITABLE_FIELDS[row.relname] ?? []).filter((name) =>
        columnNames.has(name),
      );
      return {
        name: row.relname,
        kind,
        estimatedRows: Math.round(numberOrZero(row.estimated_rows)),
        totalBytes: row.total_bytes === null ? null : numberOrZero(row.total_bytes),
        primaryKey,
        columns,
        writableFields: [...writableFields],
        canUpdate:
          this.dbWrites &&
          kind !== 'view' &&
          kind !== 'materialized_view' &&
          primaryKey.length > 0 &&
          writableFields.length > 0,
      };
    });
  }

  private async tableOf(name: string): Promise<CatalogTable> {
    const table = (await this.listTables()).find((candidate) => candidate.name === name);
    if (!table) throw new AdminHttpError(404, 'TABLE_NOT_FOUND', '数据表不存在');
    return table;
  }

  async query(name: string, input: TableQueryInput): Promise<TableQueryResult> {
    const table = await this.tableOf(name);
    if (!Number.isInteger(input.pageSize) || input.pageSize < 1 || input.pageSize > 100) {
      throw new AdminHttpError(400, 'INVALID_QUERY', '每页条数无效');
    }
    if (!Number.isInteger(input.offset) || input.offset < 0 || input.offset > MAX_OFFSET) {
      throw new AdminHttpError(400, 'INVALID_QUERY', '分页偏移无效');
    }
    if (input.filters.length > MAX_FILTERS) {
      throw new AdminHttpError(400, 'INVALID_QUERY', '筛选条件过多');
    }
    const columns = new Map(table.columns.map((column) => [column.name, column]));
    const params: unknown[] = [];
    const conditions: string[] = [];
    const addParam = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };

    for (const filter of input.filters) {
      const column = columns.get(filter.column);
      if (!column) throw new AdminHttpError(400, 'INVALID_QUERY', '筛选列不存在');
      const identifier = quoteIdentifier(column.name);
      if (filter.op === 'isNull') {
        conditions.push(`${identifier} IS NULL`);
        continue;
      }
      if (filter.op === 'notNull') {
        conditions.push(`${identifier} IS NOT NULL`);
        continue;
      }
      if (filter.value === undefined) {
        throw new AdminHttpError(400, 'INVALID_QUERY', '筛选值不能为空');
      }
      if (filter.value.length > MAX_VALUE_LENGTH) {
        throw new AdminHttpError(400, 'INVALID_QUERY', '筛选值过长');
      }
      switch (filter.op) {
        case 'eq':
          conditions.push(`${identifier} = ${addParam(filter.value)}`);
          break;
        case 'neq':
          conditions.push(`${identifier} <> ${addParam(filter.value)}`);
          break;
        case 'contains':
          conditions.push(`${identifier}::text ILIKE ${addParam(`%${escapeLike(filter.value)}%`)} ESCAPE '\\'`);
          break;
        case 'startsWith':
          conditions.push(`${identifier}::text ILIKE ${addParam(`${escapeLike(filter.value)}%`)} ESCAPE '\\'`);
          break;
        case 'gt':
        case 'gte':
        case 'lt':
        case 'lte': {
          const symbol = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[filter.op];
          conditions.push(`${identifier} ${symbol} ${addParam(filter.value)}`);
          break;
        }
        default:
          throw new AdminHttpError(400, 'INVALID_QUERY', '筛选操作符无效');
      }
    }

    let orderBy = '';
    if (input.sort) {
      if (!columns.has(input.sort.column)) {
        throw new AdminHttpError(400, 'INVALID_QUERY', '排序列不存在');
      }
      orderBy = `ORDER BY ${quoteIdentifier(input.sort.column)} ${input.sort.direction === 'desc' ? 'DESC' : 'ASC'}`;
    } else if (table.primaryKey.length > 0) {
      orderBy = `ORDER BY ${table.primaryKey.map(quoteIdentifier).join(', ')} ASC`;
    }

    const hasVersion = table.kind === 'table' || table.kind === 'partitioned_table';
    const selectColumns = table.columns.map((column) => quoteIdentifier(column.name));
    if (hasVersion) selectColumns.push('xmin::text AS "__admin_version"');
    const limit = addParam(input.pageSize + 1);
    const offset = addParam(input.offset);
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const sql = `
      SELECT ${selectColumns.join(', ')}
      FROM "desk".${quoteIdentifier(table.name)}
      ${where}
      ${orderBy}
      LIMIT ${limit} OFFSET ${offset}
    `;

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query("SET LOCAL statement_timeout = '5000ms'");
      const result = await client.query<Record<string, unknown>>(sql, params);
      await client.query('COMMIT');
      const hasMore = result.rows.length > input.pageSize;
      const rows = result.rows.slice(0, input.pageSize).map((row) => {
        const values: Record<string, unknown> = {};
        for (const column of table.columns) {
          values[column.name] = serializeValue(row[column.name]);
        }
        return {
          values,
          version: hasVersion ? String(row.__admin_version ?? '') || null : null,
        };
      });
      return {
        table: table.name,
        columns: table.columns,
        primaryKey: table.primaryKey,
        rows,
        pageSize: input.pageSize,
        offset: input.offset,
        hasMore,
        estimatedRows: table.estimatedRows,
      };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // 保留原始错误
      }
      normalizeError(error);
    } finally {
      client.release();
    }
  }

  async update(name: string, input: UserUpdateInput, actor: string): Promise<TableRow> {
    if (name !== 'users') {
      const table = await this.tableOf(name);
      if (!table.canUpdate) {
        throw new AdminHttpError(403, 'TABLE_READ_ONLY', '该表不允许通过管理台修改');
      }
      throw new AdminHttpError(403, 'TABLE_READ_ONLY', '该表尚未提供受控编辑');
    }
    if (!this.dbWrites) {
      throw new AdminHttpError(403, 'DB_WRITES_DISABLED', '数据库编辑未开启');
    }
    const table = await this.tableOf('users');
    if (!table.canUpdate) {
      throw new AdminHttpError(403, 'TABLE_READ_ONLY', '该表不允许通过管理台修改');
    }
    const id = input.pk.id.trim();
    if (!id || id.length > 64) throw new AdminHttpError(422, 'INVALID_VALUE', '主键无效');
    if (!/^[0-9]{1,10}$/.test(input.version)) {
      throw new AdminHttpError(422, 'INVALID_VALUE', '行版本无效');
    }
    const allowed = new Set(table.writableFields);
    const entries = Object.entries(input.changes);
    if (entries.length === 0) {
      throw new AdminHttpError(422, 'INVALID_VALUE', '至少修改一个字段');
    }

    const values: Array<{ column: string; value: unknown }> = [];
    for (const [field, rawValue] of entries) {
      if (!allowed.has(field)) {
        throw new AdminHttpError(422, 'FIELD_NOT_WRITABLE', '该字段不允许修改');
      }
      if (field === 'nickname') {
        if (typeof rawValue !== 'string') {
          throw new AdminHttpError(422, 'INVALID_VALUE', '昵称必须是文本');
        }
        try {
          values.push({ column: field, value: requireNickname(rawValue) });
        } catch (error) {
          if (error instanceof BizError) {
            throw new AdminHttpError(422, 'INVALID_VALUE', error.message);
          }
          throw error;
        }
        continue;
      }
      if (rawValue === null) {
        values.push({ column: field, value: null });
        continue;
      }
      if (typeof rawValue !== 'string') {
        throw new AdminHttpError(422, 'INVALID_VALUE', '地区必须是文本或空值');
      }
      const trimmed = rawValue.trim();
      if (Array.from(trimmed).length > 64) {
        throw new AdminHttpError(422, 'INVALID_VALUE', '地区最多 64 个字');
      }
      values.push({ column: field, value: trimmed || null });
    }

    const params: unknown[] = [];
    const assignments = values.map(({ column, value }) => {
      params.push(value);
      return `${quoteIdentifier(column)} = $${params.length}`;
    });
    if (values.some(({ column }) => column === 'nickname')) {
      assignments.push('"profile_updated_at" = now()');
    }
    assignments.push('"update_time" = now()');
    params.push(id);
    const idParam = `$${params.length}`;
    params.push(input.version);
    const versionParam = `$${params.length}`;

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<Record<string, unknown>>(
        `UPDATE "desk"."users"
         SET ${assignments.join(', ')}
         WHERE "id" = ${idParam} AND xmin = ${versionParam}::xid AND "deleted_at" IS NULL
         RETURNING "id", "nickname", "province", "city", "update_time",
                   xmin::text AS "__admin_version"`,
        params,
      );
      if (result.rowCount === 0) {
        const existing = await client.query('SELECT 1 FROM "desk"."users" WHERE "id" = $1', [id]);
        if (existing.rowCount === 0) {
          throw new AdminHttpError(404, 'ROW_NOT_FOUND', '记录不存在或已删除');
        }
        throw new AdminHttpError(409, 'VERSION_CONFLICT', '记录已被其他操作修改，请刷新后重试');
      }
      const row = result.rows[0] ?? {};
      await client.query(
        `INSERT INTO "desk"."admin_audit_log"
           (actor, action, table_name, row_key, changed_columns, outcome)
         VALUES ($1, 'update', 'users', $2::jsonb, $3::text[], 'success')`,
        [actor, JSON.stringify({ id }), values.map((entry) => entry.column).sort()],
      );
      await client.query('COMMIT');
      return {
        values: {
          id: String(row.id ?? ''),
          nickname: serializeValue(row.nickname),
          province: serializeValue(row.province),
          city: serializeValue(row.city),
          update_time: serializeValue(row.update_time),
        },
        version: String(row.__admin_version ?? '') || null,
      };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // 保留原始错误
      }
      normalizeError(error);
    } finally {
      client.release();
    }
  }

  async listAudit(limit = 50): Promise<AuditEntry[]> {
    const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 100);
    const result = await this.pool.query<{
      id: string;
      occurred_at: Date;
      actor: string;
      action: string;
      table_name: string;
      row_key: unknown;
      changed_columns: string[];
    }>(
      `SELECT id, occurred_at, actor, action, table_name, row_key, changed_columns
       FROM "desk"."admin_audit_log"
       ORDER BY occurred_at DESC, id DESC
       LIMIT $1`,
      [safeLimit],
    );
    return result.rows.map((row) => ({
      id: String(row.id),
      occurredAt: row.occurred_at.toISOString(),
      actor: row.actor,
      action: row.action,
      tableName: row.table_name,
      rowKey: row.row_key,
      changedColumns: row.changed_columns,
    }));
  }
}
