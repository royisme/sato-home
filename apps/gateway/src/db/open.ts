import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/pi-durable/storage/sqlite";
import { MIGRATIONS } from "./migrations";

/**
 * bun:sqlite behind Pi Durable's asynchronous facade. Pi Durable and the ha_* tables
 * share this one adapter so a Pi transaction and a host write never overtake each other.
 */
class BunSqliteDatabase implements SqliteDatabase {
  private readonly sqlite: Database;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(path: string) {
    this.sqlite = new Database(path, { create: true });
    this.sqlite.exec("PRAGMA journal_mode = WAL");
    this.sqlite.exec("PRAGMA synchronous = NORMAL");
    this.sqlite.exec("PRAGMA busy_timeout = 5000");
  }

  private queue<T>(operation: () => T | Promise<T>): Promise<T> {
    const run = this.tail.then(
      () => operation(),
      () => operation(),
    );
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  exec(sql: string): Promise<void> {
    return this.queue(() => {
      this.sqlite.exec(sql);
    });
  }

  run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.queue(() => {
      this.sqlite.query(sql).run(...params);
    });
  }

  runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.queue(() => Number(this.sqlite.query(sql).run(...params).changes));
  }

  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    // bun:sqlite returns null for no rows; the portable core expects undefined like node:sqlite.
    return this.queue(() => {
      const row = this.sqlite.query(sql).get(...params) as T | null | undefined;
      return row === null ? undefined : row;
    });
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    // boundary: bun:sqlite returns untyped rows; the caller names the row type
    return this.queue(() => this.sqlite.query(sql).all(...params) as unknown as T[]);
  }

  transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.queue(() => this.runTransaction(callback));
  }

  private async runTransaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    this.sqlite.exec("BEGIN IMMEDIATE");
    let active = true;
    const assertActive = () => {
      if (!active) throw new Error("SQLite transaction handle is no longer active");
    };
    const handle: SqliteExecutor = {
      exec: async (sql: string) => {
        assertActive();
        this.sqlite.exec(sql);
      },
      run: async (sql: string, ...params: SqliteValue[]) => {
        assertActive();
        this.sqlite.query(sql).run(...params);
      },
      runCounted: async (sql: string, ...params: SqliteValue[]) => {
        assertActive();
        return Number(this.sqlite.query(sql).run(...params).changes);
      },
      get: async <T extends object>(sql: string, ...params: SqliteValue[]) => {
        assertActive();
        const row = this.sqlite.query(sql).get(...params) as T | null | undefined;
        return row === null ? undefined : row;
      },
      all: async <T extends object>(sql: string, ...params: SqliteValue[]) => {
        assertActive();
        // boundary: bun:sqlite returns untyped rows; the caller names the row type
        return this.sqlite.query(sql).all(...params) as unknown as T[];
      },
    };
    try {
      const result = await callback(handle);
      active = false;
      this.sqlite.exec("COMMIT");
      return result;
    } catch (error) {
      active = false;
      try {
        this.sqlite.exec("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "SQLite transaction failed and rollback failed");
      }
      throw error;
    }
  }

  close(): Promise<void> {
    return this.queue(() => {
      this.sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      this.sqlite.close();
    });
  }
}

async function migrate(database: SqliteDatabase) {
  const current = (await database.get<{ user_version: number }>("PRAGMA user_version"))?.user_version ?? 0;
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    await database.transaction(async (transaction) => {
      for (const statement of migration.statements) await transaction.exec(statement);
      await transaction.exec(`PRAGMA user_version = ${migration.version}`);
    });
  }
}

export type OpenedDb = {
  /** The adapter Pi Durable's SqliteStorage and the ha_* tables share. */
  database: SqliteDatabase;
  close(): Promise<void>;
};

/** Open the one SQLite file, enable WAL and apply the pending ha_* migrations. */
export async function openDb(path: string): Promise<OpenedDb> {
  mkdirSync(dirname(path), { recursive: true });
  const database = new BunSqliteDatabase(path);
  await migrate(database);
  return { database, close: () => database.close() };
}
