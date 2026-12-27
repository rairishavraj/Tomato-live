import pg from "pg";
import { PGlite } from "@electric-sql/pglite";
import { mkdirSync } from "node:fs";
import type { AppEnv } from "../config/env.js";

const { Pool } = pg;

export interface QueryResultRow {
  [column: string]: unknown;
}

export interface QueryResult<T = QueryResultRow> {
  rows: T[];
  rowCount: number;
}

export interface DbClient {
  query<T = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<T>>;
}

export interface Database extends DbClient {
  readonly mode: "postgres" | "pglite";
  exec(sql: string): Promise<void>;
  withTransaction<T>(fn: (client: DbClient) => Promise<T>): Promise<T>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

/**
 * Simple FIFO mutex for PGlite because a single embedded PGlite instance
 * shares one connection (unlike a pg.Pool of concurrent connections).
 * Transactions execute strictly serialized on PGlite, matching Postgres
 * row-lock isolation semantics for race tests.
 */
class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.chain;
    this.chain = prev.then(() => next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export async function createDatabase(env: AppEnv): Promise<Database> {
  if (env.DATABASE_URL) {
    const pool = new Pool({
      connectionString: env.DATABASE_URL,
      max: 25,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      ssl:
        env.NODE_ENV === "production" && !env.DATABASE_URL.includes("localhost")
          ? { rejectUnauthorized: false }
          : undefined,
    });

    return {
      mode: "postgres",
      async query<T = QueryResultRow>(
        text: string,
        values?: unknown[],
      ): Promise<QueryResult<T>> {
        const res = await pool.query(text, values);
        return { rows: res.rows as T[], rowCount: res.rowCount ?? res.rows.length };
      },
      async exec(sql: string): Promise<void> {
        await pool.query(sql);
      },
      async withTransaction<T>(fn: (client: DbClient) => Promise<T>): Promise<T> {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const result = await fn({
            async query<R = QueryResultRow>(
              text: string,
              values?: unknown[],
            ): Promise<QueryResult<R>> {
              const res = await client.query(text, values);
              return { rows: res.rows as R[], rowCount: res.rowCount ?? res.rows.length };
            },
          });
          await client.query("COMMIT");
          return result;
        } catch (err) {
          await client.query("ROLLBACK").catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      },
      async ping(): Promise<boolean> {
        await pool.query("SELECT 1");
        return true;
      },
      async close(): Promise<void> {
        await pool.end();
      },
    };
  }

  // Embedded PostgreSQL (WASM) for zero-setup local dev and automated tests.
  const dataDir =
    env.NODE_ENV === "test" || env.PGLITE_DATA_DIR === "memory://"
      ? undefined
      : env.PGLITE_DATA_DIR;

  if (dataDir) {
    mkdirSync(dataDir, { recursive: true });
  }

  const pglite = dataDir ? new PGlite(dataDir) : new PGlite();
  await pglite.waitReady;
  const mutex = new AsyncMutex();

  const rawQuery = async <T = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<T>> => {
    const res = await pglite.query<T>(text, values);
    return {
      rows: res.rows,
      rowCount: res.affectedRows ?? res.rows.length,
    };
  };

  return {
    mode: "pglite",
    query<T = QueryResultRow>(
      text: string,
      values?: unknown[],
    ): Promise<QueryResult<T>> {
      return mutex.run(() => rawQuery<T>(text, values));
    },
    exec(sql: string): Promise<void> {
      return mutex.run(async () => {
        await pglite.exec(sql);
      });
    },
    withTransaction<T>(fn: (client: DbClient) => Promise<T>): Promise<T> {
      return mutex.run(async () => {
        await pglite.exec("BEGIN");
        try {
          const result = await fn({ query: rawQuery });
          await pglite.exec("COMMIT");
          return result;
        } catch (err) {
          await pglite.exec("ROLLBACK").catch(() => {});
          throw err;
        }
      });
    },
    async ping(): Promise<boolean> {
      await mutex.run(() => pglite.query("SELECT 1"));
      return true;
    },
    async close(): Promise<void> {
      await pglite.close();
    },
  };
}
