import { useSession } from "../../shell/session";
import { holds } from "../../ui";
import type { Expense } from "./api";

/** What the signed-in person may do in Expenses, by the permissions the server checks (routes.ts). */
export interface ExpenseAccess {
  /** expenses:admin: every person's expenses, the status, policies and settings. */
  admin: boolean;
  /** expenses:write: add, change and delete their own expenses. */
  write: boolean;
}

export function useExpenseAccess(): ExpenseAccess {
  const { me } = useSession();
  return { admin: holds(me.permissions, me.roles, "expenses:admin"), write: holds(me.permissions, me.roles, "expenses:write") };
}

/** Whether this person may change this expense: the server keeps a reimbursed expense for admins. */
export const canChange = (access: ExpenseAccess, expense: Pick<Expense, "status">): boolean =>
  access.write && (access.admin || expense.status !== "reimbursed");
