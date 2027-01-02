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

async function discard(entry: Pooled): Promise<void> {
  const index = pool.indexOf(entry);
  if (index >= 0) pool.splice(index, 1);
  await entry.db.close().catch(() => undefined);
}

export async function createPgliteDb(): Promise<Db> {
  let entry = pool.find((candidate) => !candidate.leased);
  let reused = false;
  if (entry) {
    // Reserva síncrona, antes de qualquer await, para duas criações simultâneas
    // não receberem a mesma instância.
    entry.leased = true;
    try {
      await resetSchema(entry.db);
      reused = true;
    } catch {
      // Instância inutilizável: fecha de verdade e começa outra.
      await discard(entry);
      entry = undefined;
    }
  }
  if (!entry || !reused) {
    entry = { db: new PGlite(), leased: true };
    pool.push(entry);
  }
  const current = entry;
  const db = current.db;
  let closed = false;
  // Depois que o lease termina, nem transações antigas ainda em andamento podem
  // tocar a instância, que pode já pertencer ao teste seguinte.
  let released = false;
  // Queries em voo (inclusive escritas em segundo plano já iniciadas) terminam
  // antes de o banco voltar ao pool.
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
  const ensureLeased = () => {
    if (released) throw new Error("PGlite is closed");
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
    ensureLeased();
    const result = await db.query<T>(sql, params);
    return { rows: result.rows };
  };
  const txExec = async (sql: string) => {
    ensureLeased();
    await db.exec(sql);
  };
  return {
    query,
    exec,
    async transaction<T>(fn: (tx: DbTransaction) => Promise<T>) {
      ensureOpen();
      return track(async () => {
        ensureLeased();
        await db.exec("BEGIN");
        try {
          const result = await fn({ query: txQuery, exec: txExec });
          ensureLeased();
          await db.exec("COMMIT");
          return result;
        } catch (error) {
          if (!released) {
            try {
              await db.exec("ROLLBACK");
            } catch {
              // O erro original é o que importa.
            }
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
      released = true;
      if (pending > 0) {
        // Ainda há trabalho antigo em andamento: não reaproveita esta instância.
        await discard(current);
        return;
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
