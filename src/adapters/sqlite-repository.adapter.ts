import type { Database } from "bun:sqlite";
import type { SessionRepositoryPort } from "../ports/outbound";
import { openBotDatabase } from "../storage/db";
import { BotRepository } from "../storage/repository";

export function createSqliteRepository(dbPath: string): {
  db: Database;
  repo: SessionRepositoryPort;
  repository: BotRepository;
} {
  const db = openBotDatabase(dbPath);
  const repository = new BotRepository(db);
  return { db, repo: repository, repository };
}
