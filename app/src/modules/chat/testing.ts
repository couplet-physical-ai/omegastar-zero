// What the chat server answers through the proxy when it turns a request down. Only tests import this file.
import type { Reply } from "../../ui/form/testing";

export const refused = (msg: string, varName?: string): Reply => ({
  status: 400,
  body: { result: "error", msg, code: "BAD_REQUEST", ...(varName ? { var_name: varName } : {}) },
});
