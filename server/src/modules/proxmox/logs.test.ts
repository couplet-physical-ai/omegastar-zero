import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { fromValue, parseJson } from "../../core/index.ts";

import clusterTasks from "./fixtures/cluster_tasks.json" with { type: "text" };
import nodeTasksVzdump from "./fixtures/node_tasks_vzdump.json" with { type: "text" };
import type { ClusterLogEntry, TaskEntry } from "./pve.ts";
import { installMocks } from "./test-mocks.ts";

await installMocks();
const { isCursor, logLine, taskView } = await import("./logs.ts");
const { TaskEntrySchema } = await import("./pve.ts");

function tasks(fixture: string): TaskEntry[] {
  const doc = parseJson(fixture) as { data: unknown };
  return fromValue(z.array(TaskEntrySchema), doc.data);
}

describe("logs", () => {
  test("tasks say whether they went well", () => {
    const views = tasks(clusterTasks).map((entry) => taskView("omzlab", entry));
    const failed = views.find((t) => t.status === "job errors");
    expect(failed).toBeDefined();
    expect(failed?.ok).toBe(false);
    expect(failed?.type).toBe("vzdump");
    expect(failed?.node.startsWith("omzlab/pve-")).toBe(true);
    expect(views.filter((t) => t.status === "OK").every((t) => t.ok)).toBe(true);
    const running: TaskEntry = {
      upid: "UPID:pve-1:0000A:0000B:6B22D22F:qmigrate:190:root@pam:",
      node: "pve-1",
      type: "qmigrate",
      id: "190",
      user: "root@pam",
      status: null,
      starttime: 1n,
      endtime: null,
    };
    const view = taskView("omzlab", running);
    expect([view.status, view.ok]).toEqual(["running", true]);
    const first = tasks(nodeTasksVzdump)[0];
    if (first === undefined) {
      throw new Error("the fixture has tasks");
    }
    const warned: TaskEntry = { ...first, status: "WARNINGS: 2" };
    expect(taskView("omzlab", warned).ok).toBe(true);
  });

  test("journal cursors are not lines", () => {
    expect(
      isCursor(
        "s=de2012dd8c6e46aca87343f08bb5a7be;i=128a;b=df8b3f5b55a64350834e5cfb31336ba3;m=af35ab28;t=662c4a6c7cc34;x=2fff7a60a04adeed",
      ),
    ).toBe(true);
    expect(isCursor("Dec 16 18:45:56 pve-2 pmxcfs[18588]: [status] notice: received log")).toBe(false);
    expect(isCursor("s=1 is not a cursor")).toBe(false);
  });

  test("cluster log lines carry utc time node and tag", () => {
    const entry: ClusterLogEntry = {
      time: 1_797_444_143n,
      node: "pve-1",
      tag: "pvedaemon",
      pid: 1234n,
      msg: "starting task UPID:pve-1:1:2:3:vzdump:102:root@pam:",
    };
    expect(logLine(entry)).toBe(
      "2026-12-16T18:02:23Z pve-1 pvedaemon[1234]: starting task UPID:pve-1:1:2:3:vzdump:102:root@pam:",
    );
    const bare: ClusterLogEntry = { ...entry, pid: 0n };
    expect(logLine(bare)).toContain(" pve-1 pvedaemon: ");
  });

  test("a cluster log entry without a time keeps the empty time column", () => {
    const entry: ClusterLogEntry = { time: null, node: "pve-1", tag: "pmxcfs", pid: null, msg: "m" };
    expect(logLine(entry)).toBe(" pve-1 pmxcfs: m");
  });
});
