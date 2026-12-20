/// Why a runtime operation failed. Commands are named by their program and subcommand only,
/// never their arguments. `kind` is the Rust variant name.
export type RuntimeErrorVariant =
  /// `source` is the OS error (`io::Error`).
  | { kind: "Spawn"; command: string; source: unknown }
  | { kind: "Timeout"; command: string; seconds: number }
  | { kind: "Failed"; command: string; output: string }
  /// `source` is the JSON parse error.
  | { kind: "Answer"; command: string; source: unknown }
  | { kind: "NoAddress"; service: string; what: string };

function display(variant: RuntimeErrorVariant): string {
  switch (variant.kind) {
    case "Spawn":
      return `cannot run \`${variant.command}\``;
    case "Timeout":
      return `\`${variant.command}\` did not finish within ${variant.seconds} s`;
    case "Failed":
      return `\`${variant.command}\` failed: ${variant.output}`;
    case "Answer":
      return `unexpected answer from \`${variant.command}\``;
    case "NoAddress":
      return `the ${variant.service} Service has no ${variant.what}`;
  }
}

/// The text of a source error: its message.
function sourceText(source: unknown): string {
  return source instanceof Error ? source.message : String(source);
}

export class RuntimeError extends Error {
  readonly variant: RuntimeErrorVariant;

  constructor(variant: RuntimeErrorVariant) {
    super(display(variant));
    this.name = "RuntimeError";
    this.variant = variant;
  }

  get kind(): RuntimeErrorVariant["kind"] {
    return this.variant.kind;
  }

  /// The source error, for the variants that carry one.
  get source(): unknown {
    switch (this.variant.kind) {
      case "Spawn":
      case "Answer":
        return this.variant.source;
      default:
        return undefined;
    }
  }

  /// The error and its causes on one line.
  chain(): string {
    switch (this.variant.kind) {
      case "Spawn":
      case "Answer":
        return `${this.message}: ${sourceText(this.variant.source)}`;
      default:
        return this.message;
    }
  }

  /// Passes a `RuntimeError` through; the enum has no `#[from]` conversions, so anything else is rethrown.
  static from(error: unknown): RuntimeError {
    if (error instanceof RuntimeError) {
      return error;
    }
    throw error;
  }
}
