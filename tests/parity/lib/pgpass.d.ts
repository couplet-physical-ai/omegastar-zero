// Types for pgpass 1.0.6, which ships none: the password file lookup node-postgres uses.
declare module "pgpass" {
  interface ConnInfo {
    host?: string;
    port?: number | string;
    database?: string;
    user?: string;
  }
  /** Calls back with the password of the first matching line of PGPASSFILE or ~/.pgpass, or undefined. */
  function pgpass(connInfo: ConnInfo, callback: (password: string | undefined) => void): void;
  export default pgpass;
}
