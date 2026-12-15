/**
 * The account list kept per Unified login system user, on a real Postgres with
 * every migration applied: unknown until the first login, then each login's
 * list replaces the previous one.
 */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../app/generated/prisma/client";

const state = vi.hoisted(() => ({
  db: undefined as unknown as import("../app/generated/prisma/client").PrismaClient,
}));
vi.mock("@/lib/db/client", () => ({ get prisma() { return state.db; } }));

import { previouslyListedFor, rememberListed } from "@/lib/instagram/connect-choice";

const databaseUrl = process.env.TEST_DATABASE_URL;
const schema = `sysuser_${randomBytes(4).toString("hex")}`;
let sql: Client;

describe.skipIf(!databaseUrl)("account list per system user", () => {
  beforeAll(async () => {
    sql = new Client({ connectionString: databaseUrl });
    await sql.connect();
    await sql.query(`CREATE SCHEMA "${schema}"`);
    await sql.query(`SET search_path TO "${schema}"`);
    const root = path.join(__dirname, "..", "prisma", "migrations");
    for (const dir of readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      await sql.query(readFileSync(path.join(root, dir.name, "migration.sql"), "utf8"));
    }
    state.db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }, { schema }) });
  }, 60_000);

  afterAll(async () => {
    await state.db?.$disconnect();
    if (sql) {
      await sql.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await sql.end();
    }
  });

  it("is unknown before the first login, then each login's list replaces the previous one", async () => {
    expect(await previouslyListedFor("122000000000001")).toBeNull();
    await rememberListed("122000000000001", ["ig1", "ig2"]);
    expect(await previouslyListedFor("122000000000001")).toEqual(new Set(["ig1", "ig2"]));
    await rememberListed("122000000000001", ["ig1", "ig2", "ig3"]);
    expect(await previouslyListedFor("122000000000001")).toEqual(new Set(["ig1", "ig2", "ig3"]));
    // Another portfolio's system user has its own list.
    expect(await previouslyListedFor("122000000000002")).toBeNull();
  });

  it("without the system user's id nothing is kept or read", async () => {
    await rememberListed(null, ["ig9"]);
    expect(await previouslyListedFor(null)).toBeNull();
    expect(await state.db.metaSystemUserAssets.count()).toBe(1);
  });
});
