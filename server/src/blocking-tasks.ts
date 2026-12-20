import { type BlockingTasks, registry, tasks as coreTasks } from "./core/blocking.ts";

// Every task the blocking pool can run (see core/blocking.ts), named `<module>.<task>`. The pool's worker imports
// these entries, so a module's tasks reach it only through here. Each module's thread uncomments its own two lines
// (the import here and the entry below) and touches nothing else, so branches merge without conflicts.
// A module's `blocking.ts` exports `tasks`, for example:
//
//   export const tasks = {
//     toProseMirror: (args: { markdown: string }) => markdownToDoc(args.markdown),
//   };
//
// called as `runBlocking<PmDoc>("docs.toProseMirror", { markdown })`.
import { tasks as docsTasks } from "./modules/docs/blocking.ts";
import { tasks as driveTasks } from "./modules/drive/rooms/export.ts";

export const TASKS: BlockingTasks = registry({
  core: coreTasks,
  docs: docsTasks,
  drive: driveTasks,
});
