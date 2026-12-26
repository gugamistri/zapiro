import { PGlite } from "@electric-sql/pglite";
import type { Db, DbTransaction, QueryResult } from "../src/db.js";

export async function createPgliteDb(): Promise<Db> {
  const db = new PGlite();
  const query = async <T>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> => {
    const result = await db.query<T>(sql, params);
    return { rows: result.rows };
  };
  return {
    query,
    async exec(sql: string) {
      await db.exec(sql);
    },
    async transaction<T>(fn: (tx: DbTransaction) => Promise<T>) {
      await db.exec("BEGIN");
      try {
        const result = await fn({
          query,
          async exec(sql: string) {
            await db.exec(sql);
          },
        });
        await db.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          await db.exec("ROLLBACK");
        } catch {
          // O erro original é o que importa.
        }
        throw error;
      }
    },
    async close() {
      await db.close();
    },
  };
}
