import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import pg from 'pg';

const url = process.env.DATABASE_URL;

export type DbClient = {
  query: (sql: string, p?: unknown[]) => Promise<{ rows: any[] }>;
  release: () => void;
};

type PoolLike = {
  query: (sql: string, p?: unknown[]) => Promise<{ rows: any[] }>;
  connect: () => Promise<DbClient>;
  end: () => Promise<void>;
};

let poolPromise: Promise<PoolLike> | null = null;

async function createPglitePool(): Promise<PoolLike> {
  const { PGlite } = await import('@electric-sql/pglite');
  const defaultDir = process.env.VERCEL ? '/tmp/twiggy-pgdata' : 'data/pgdata';
  const dataDir = process.env.PGLITE_DIR ?? (url?.startsWith('pglite:') ? url.slice('pglite:'.length) : defaultDir);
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
      lock = new Promise<void>((r) => { release = r; });
      await prev;
      let released = false;
      return {
        query: execQuery,
        release: () => { if (!released) { released = true; release(); } },
      };
    },
    end: () => db.close(),
  };
}

function getPool(): Promise<PoolLike> {
  if (!poolPromise) {
    poolPromise =
      url && /^postgres(ql)?:\/\//.test(url)
        ? Promise.resolve(new pg.Pool({ connectionString: url }) as unknown as PoolLike)
        : createPglitePool();
  }
  return poolPromise;
}

export const pool = {
  query: async (sql: string, p?: unknown[]) => (await getPool()).query(sql, p),
  connect: async () => (await getPool()).connect(),
  end: async () => { if (poolPromise) await (await poolPromise).end(); poolPromise = null; },
};

export const q = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows;
