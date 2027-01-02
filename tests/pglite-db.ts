import { PGlite } from "@electric-sql/pglite";
import type { Db, DbTransaction, QueryResult } from "../src/db.js";

// Cada instância PGlite custa ~1,5 s para iniciar. Os testes criam um banco por
// teste, então as instâncias liberadas por close() ficam num pool do processo
// (um processo por arquivo, com isolate) e são reaproveitadas depois de zerar o schema.
interface Pooled {
  db: PGlite;
  leased: boolean;
}

const pool: Pooled[] = [];

async function resetSchema(db: PGlite): Promise<void> {
  // DISCARD ALL desfaz estado de sessão (prepared statements, search_path);
  // o DROP SCHEMA zera tabelas, dados e sequências.
  // DISCARD ALL precisa rodar fora de bloco de transação; exec com vários comandos
  // roda dentro de um, então ele vai sozinho.
  await db.exec("ROLLBACK").catch(() => undefined);
  await db.exec("DISCARD ALL");
  await db.exec("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
}

export async function createPgliteDb(): Promise<Db> {
  let entry = pool.find((candidate) => !candidate.leased);
  if (entry) {
    try {
      await resetSchema(entry.db);
    } catch {
      // Instância inutilizável: fecha de verdade e começa outra.
      pool.splice(pool.indexOf(entry), 1);
      await entry.db.close().catch(() => undefined);
      entry = undefined;
    }
  }
  if (!entry) {
    entry = { db: new PGlite(), leased: false };
    pool.push(entry);
  }
  entry.leased = true;
  const current = entry;
  const db = current.db;
  let closed = false;
  // Escritas em segundo plano (ex.: telemetria mcp_call_log) podem estar em voo
  // quando o teste termina; o banco só volta ao pool depois que elas acabam.
  let pending = 0;
  const track = async <T>(fn: () => Promise<T>): Promise<T> => {
    pending += 1;
    try {
      return await fn();
    } finally {
      pending -= 1;
    }
  };
  const ensureOpen = () => {
    if (closed) throw new Error("PGlite is closed");
  };
  const query = async <T>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> => {
    ensureOpen();
    return track(async () => {
      const result = await db.query<T>(sql, params);
      return { rows: result.rows };
    });
  };
  const exec = async (sql: string) => {
    ensureOpen();
    await track(() => db.exec(sql));
  };
  const txQuery = async <T>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> => {
    const result = await db.query<T>(sql, params);
    return { rows: result.rows };
  };
  const txExec = async (sql: string) => {
    await db.exec(sql);
  };
  return {
    query,
    exec,
    async transaction<T>(fn: (tx: DbTransaction) => Promise<T>) {
      ensureOpen();
      return track(async () => {
        await db.exec("BEGIN");
        try {
          const result = await fn({ query: txQuery, exec: txExec });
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
      });
    },
    async close() {
      ensureOpen();
      closed = true;
      const deadline = Date.now() + 5000;
      while (pending > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      try {
        // Não deixa transação aberta de um teste que falhou no meio.
        await db.exec("ROLLBACK");
      } catch {
        // Sem transação aberta.
      }
      current.leased = false;
    },
  };
}
