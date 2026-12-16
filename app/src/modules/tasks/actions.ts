import { useCallback } from "react";

import { ApiError } from "../../api/client";
import { useToast } from "../../ui";
import { tasksApi } from "./api";
import { useTasks } from "./data";
import { applyPatch, toggledStatus } from "./state";
import type { Status, Task, TaskPatch } from "./types";

/**
 * Saves a change to a task. Every screen shows the change at once; when the server refuses it, they go
 * back to the task as it was and a toast says why.
 */
export function useSaveTask() {
  const { labels, publish, announce } = useTasks();
  const toast = useToast();
  return useCallback(
    async (task: Task, patch: TaskPatch, done?: string): Promise<Task | null> => {
      publish({ kind: "saved", task: applyPatch(task, patch, labels) });
      try {
        const saved = await tasksApi.update(task.ref, patch);
        publish({ kind: "saved", task: saved });
        if (done) announce(done);
        return saved;
      } catch (error) {
        publish({ kind: "saved", task });
        toast({ tone: "error", message: `${task.ref} was not saved`, hint: error instanceof ApiError ? error.message : undefined });
        return null;
      }
    },
    [labels, publish, announce, toast],
  );
}

/** Marks a task done, or open again when it is done. */
export function useToggleDone() {
  const save = useSaveTask();
  return useCallback(
    (task: Task, statuses: readonly Status[]) => {
      const next = toggledStatus(task, statuses);
      if (!next) return;
      void save(task, { status: next.id }, `${task.ref} moved to ${next.name}`);
    },
    [save],
  );
}
