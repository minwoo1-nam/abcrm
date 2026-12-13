import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { mkdirSync } from "node:fs";
import { SCHEMA_SQL } from "./schema.js";

/** PGlite(내장 Postgres)와 실제 PostgreSQL을 같은 방식으로 쓰기 위한 최소 인터페이스. */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

export interface DbOptions {
  /** postgres://... 가 있으면 실제 PostgreSQL, 없으면 내장 PGlite */
  databaseUrl?: string;
  /** PGlite 데이터 폴더. "memory" 이면 메모리에만 둔다 (테스트용) */
  dataDir?: string;
}

export async function openDb(opts: DbOptions = {}): Promise<Db> {
  const databaseUrl = opts.databaseUrl ?? process.env.DATABASE_URL;
  let db: Db;
  if (databaseUrl) {
    const pool = new pg.Pool({ connectionString: databaseUrl });
    db = {
      async query<T>(sql: string, params: unknown[] = []) {
        const res = await pool.query(sql, params);
        return res.rows as T[];
      },
      async exec(sql: string) {
        await pool.query(sql);
      },
      async close() {
        await pool.end();
      },
    };
  } else {
    const dataDir = opts.dataDir ?? process.env.ABCRM_DATA_DIR ?? "./data/pglite";
    if (dataDir !== "memory") mkdirSync(dataDir, { recursive: true });
    const lite = dataDir === "memory" ? new PGlite() : new PGlite(dataDir);
    db = {
      async query<T>(sql: string, params: unknown[] = []) {
        const res = await lite.query<T>(sql, params);
        return res.rows;
      },
      async exec(sql: string) {
        await lite.exec(sql);
      },
      async close() {
        await lite.close();
      },
    };
  }
  await db.exec(SCHEMA_SQL);
  return db;
}
