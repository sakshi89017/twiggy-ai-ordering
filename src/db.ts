import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import pg from 'pg';

const url = process.env.DATABASE_URL;

type Queryable = {
  query: (sql: string, p?: unknown[]) => Promise<{ rows: any[] }>;
  connect: () => Promise<{ query: (sql: string, p?: unknown[]) => Promise<{ rows: any[] }>; release: () => void }>;
  end: () => Promise<void>;
};

async function createPglitePool(): Promise<Queryable> {
  const { PGlite } = await import('@electric-sql/pglite');
  const dataDir = process.env.PGLITE_DIR ?? (url?.startsWith('pglite:') ? url.slice('pglite:'.length) : 'data/pgdata');
  mkdirSync(dirname(dataDir), { recursive: true });
  const db = new PGlite(dataDir);
  await db.waitReady;

  const execQuery = async (sql: string, p: unknown[] = []) => {
    if (p.length === 0 && sql.includes(';')) {
      const results = await db.exec(sql);
      return { rows: (results.at(-1)?.rows ?? []) as any[] };
    }
    const result = await db.query(sql, p);
    return { rows: result.rows as any[] };
  };

  let lock = Promise.resolve();
  return {
    query: execQuery,
    connect: async () => {
      let release!: () => void;
      const prev = lock;
      lock = new Promise<void>(r => { release = r; });
      await prev;
      let released = false;
      return {
        query: execQuery,
        release: () => {
          if (!released) {
            released = true;
            release();
          }
        },
      };
    },
    end: () => db.close(),
  };
}

export const pool: Queryable = url && /^postgres(ql)?:\/\//.test(url)
  ? new pg.Pool({ connectionString: url })
  : await createPglitePool();

export const q = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows;
