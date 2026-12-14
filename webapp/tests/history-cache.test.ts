import { expect, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { appendHistoryPage, installHistoryCacheLimits } from "../src/lib/history-cache";

function createClient() {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  installHistoryCacheLimits(client);
  return client;
}

function history(length: number) {
  return Array.from({ length }, (_, index) => ({ id: String(index) }));
}

test("full history stays mounted, then only the newest page remains without resetting freshness", async () => {
  const client = createClient();
  const queryKey = ["session-turns", "reading"];
  const observer = new QueryObserver(client, { queryKey, enabled: false });
  const detach = observer.subscribe(() => {});
  const rows = history(100);
  client.setQueryData(queryKey, rows, { updatedAt: 123 });
  await client.invalidateQueries({ queryKey, refetchType: "none" });
  expect(client.getQueryData(queryKey)).toHaveLength(100);
  detach();
  await Promise.resolve();
  expect(client.getQueryData(queryKey)).toEqual(rows.slice(0, 30));
  expect(client.getQueryState(queryKey)?.dataUpdatedAt).toBe(123);
  expect(client.getQueryState(queryKey)?.isInvalidated).toBe(true);
  client.clear();
});

test("keeps at most eight idle histories, leaves observed readers and other queries alone", async () => {
  const client = createClient();
  const queryKey = ["session-turns", "active"];
  const observer = new QueryObserver(client, { queryKey, enabled: false });
  const detach = observer.subscribe(() => {});
  client.setQueryData(queryKey, history(100));
  client.setQueryData(["sessions"], history(50));
  for (let i = 0; i < 12; i++) client.setQueryData(["session-turns", String(i)], history(100));
  await Promise.resolve();
  expect(client.getQueryData(queryKey)).toHaveLength(100);
  expect(client.getQueryData(["sessions"])).toHaveLength(50);
  expect(client.getQueryData(["session-turns", "3"])).toBeUndefined();
  const idle = client.getQueriesData<unknown[]>({ queryKey: ["session-turns"] })
    .filter(([key]) => key[1] !== "active");
  expect(idle).toHaveLength(8);
  expect(idle.reduce((total, [, rows]) => total + (rows?.length ?? 0), 0)).toBe(240);
  detach();
  client.clear();
});

test("a synchronous remount does not discard loaded pages", async () => {
  const client = createClient();
  const queryKey = ["session-turns", "returning"];
  const observer = new QueryObserver(client, { queryKey, enabled: false });
  const detach = observer.subscribe(() => {});
  client.setQueryData(queryKey, history(99));
  detach();
  const detachAgain = observer.subscribe(() => {});
  await Promise.resolve();
  expect(client.getQueryData(queryKey)).toHaveLength(99);
  detachAgain();
  client.clear();
});

test("late pagination cannot recreate evicted history or skip trimmed pages", () => {
  const rows = history(90);
  const older = rows.slice(60);
  expect(appendHistoryPage(undefined, 60, older)).toBeUndefined();
  expect(appendHistoryPage(rows.slice(0, 30), 60, older)).toBeUndefined();
  expect(appendHistoryPage(rows.slice(0, 61), 60, older)).toEqual(rows);
});
