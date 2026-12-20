//! Release versions, `MAJOR.MINOR.PATCH` with an optional pre-release, ordered the way semantic versioning orders
//! them. Parsing and ordering are the `semver` package's; this is the update crate's `Version` API around it.

import semver from "semver";

import { UpdateError } from "./errors.ts";

/// `Ordering` as -1, 0 or 1.
export type Ordering = -1 | 0 | 1;

export class Version {
  readonly #sem: semver.SemVer;

  private constructor(sem: semver.SemVer) {
    this.#sem = sem;
  }

  /// `1.2.3`, `v1.2.3`, `1.2.3-rc.1`; build metadata after `+` is dropped.
  static parse(text: string): Version {
    const sem = semver.parse(text);
    if (sem === null) throw new UpdateError({ kind: "Version", text });
    return new Version(sem);
  }

  get major(): number {
    return this.#sem.major;
  }

  get minor(): number {
    return this.#sem.minor;
  }

  get patch(): number {
    return this.#sem.patch;
  }

  /// The dot-separated identifiers after `-`; empty for a release.
  get pre(): string[] {
    return this.#sem.prerelease.map(String);
  }

  /// Whether `self` is a release, not a pre-release.
  isRelease(): boolean {
    return this.#sem.prerelease.length === 0;
  }

  /// `Ord::cmp`.
  cmp(other: Version): Ordering {
    return this.#sem.compare(other.#sem);
  }

  /// `PartialEq`: build metadata is not part of a version.
  equals(other: Version): boolean {
    return this.cmp(other) === 0;
  }

  lt(other: Version): boolean {
    return this.cmp(other) < 0;
  }

  le(other: Version): boolean {
    return this.cmp(other) <= 0;
  }

  gt(other: Version): boolean {
    return this.cmp(other) > 0;
  }

  ge(other: Version): boolean {
    return this.cmp(other) >= 0;
  }

  /// The version without build metadata.
  toString(): string {
    return this.#sem.version;
  }
}
