import { describe, expect, test } from "bun:test";

import { OmzError } from "../../core/index.ts";
import { type Change, changeData, changes, eventsFor, frame, publish } from "./live.ts";

const ONE = "00000000-0000-0000-0000-000000000001";
const TWO = "00000000-0000-0000-0000-000000000002";

function change(kind: string, owner: string): Change {
  return { kind, document_id: "7", recipient_id: "2", actor_name: "Bob", owner };
}

async function read(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const { value } = await reader.read();
  await reader.cancel();
  return new TextDecoder().decode(value);
}

describe("live", () => {
  test("people hear about their own documents only", async () => {
    const stream = changes(ONE);
    publish(change("document.viewed", TWO));
    publish(change("document.signed", ONE));
    const first = await read(stream);
    expect(first).toContain("document.signed");
    expect(first).toBe(
      'event: document.signed\ndata: {"document_id":"7","recipient_id":"2","actor_name":"Bob"}\n\n',
    );
    expect(JSON.parse(changeData(change("document.signed", ONE)))).toEqual({
      document_id: "7",
      recipient_id: "2",
      actor_name: "Bob",
    });
  });

  test("a stream that falls behind hears how much it missed", async () => {
    const stream = changes(ONE);
    for (let i = 0; i < 300; i += 1) publish(change("document.updated", ONE));
    expect(await read(stream)).toBe("event: lagged\ndata: 44\n\n");
    expect(frame("x", "a\nb")).toBe("event: x\ndata: a\ndata: b\n\n");
  });

  test("the stream needs sign:read", async () => {
    const anonymous = {
      require(): void {
        throw OmzError.unauthorized();
      },
      person: () => null,
    };
    expect(() => eventsFor(anonymous)).toThrow(OmzError);
    let caught: unknown = null;
    try {
      eventsFor(anonymous);
    } catch (error) {
      caught = error;
    }
    expect((caught as OmzError).body().error.code).toBe("unauthorized");
    const granted: string[] = [];
    const reader = {
      require(permission: string): void {
        granted.push(permission);
      },
      person: () => ONE,
    };
    const response = eventsFor(reader);
    expect(granted).toEqual(["sign:read"]);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("cache-control")).toBe("no-cache");
    await response.body?.cancel();
    const keyWithoutPerson = { require(): void {}, person: () => null };
    expect(() => eventsFor(keyWithoutPerson)).toThrow(OmzError);
  });
});
