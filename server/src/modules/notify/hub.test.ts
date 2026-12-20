import { expect, test } from "bun:test";

import { Live, channels, publish, subscribe } from "./hub.ts";

test("events_reach_only_the_person_they_are_for", async () => {
  const ada = Bun.randomUUIDv7();
  const mara = Bun.randomUUIDv7();
  const adaStream = subscribe(ada);
  const maraStream = subscribe(mara);
  publish(ada, Live.Unread(2));
  expect(await adaStream.recv()).toEqual(Live.Unread(2));
  expect(maraStream.tryRecv()).toBeUndefined();
  adaStream.close();
  maraStream.close();
});

test("a_channel_nobody_listens_to_is_dropped", () => {
  const person = Bun.randomUUIDv7();
  subscribe(person).close();
  expect(channels().has(person)).toBe(true);
  publish(person, Live.Unread(1));
  expect(channels().has(person)).toBe(false);
  publish(Bun.randomUUIDv7(), Live.Unread(1));
});
