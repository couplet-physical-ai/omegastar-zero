import { describe, expect, test } from "bun:test";

import { meetingGuest, pageLoad } from "./service-lock.ts";

function request(method: string, headers: Record<string, string>): Request {
  return new Request("https://erp.work.example.com/", { method, headers });
}

describe("service lock", () => {
  test("only a GET or HEAD a browser loads as a page counts as a page load", () => {
    expect(pageLoad(request("GET", { "sec-fetch-mode": "navigate" }))).toBe(true);
    expect(pageLoad(request("HEAD", { accept: "text/html,application/xhtml+xml" }))).toBe(true);
    expect(pageLoad(request("GET", { accept: "application/json" }))).toBe(false);
    expect(pageLoad(request("GET", { "sec-fetch-mode": "cors" }))).toBe(false);
    expect(pageLoad(request("GET", { "sec-fetch-mode": "websocket", upgrade: "websocket" }))).toBe(false);
    expect(pageLoad(request("POST", { "sec-fetch-mode": "navigate", accept: "text/html" }))).toBe(false);
  });

  test("meeting chat connections without a room token count as a guest", () => {
    expect(meetingGuest("https://meet.work.example.com/xmpp-websocket?room=a")).toBe(true);
    expect(meetingGuest("https://meet.work.example.com/http-bind")).toBe(true);
    expect(meetingGuest("https://meet.work.example.com/http-bind/")).toBe(true);
    expect(meetingGuest("https://meet.work.example.com/%78mpp-websocket")).toBe(true);
    expect(meetingGuest("https://meet.work.example.com/xmpp-websocket?token=abc")).toBe(false);
    expect(meetingGuest("https://meet.work.example.com/config.js")).toBe(false);
    expect(meetingGuest("https://meet.work.example.com/%zz")).toBe(false);
  });
});
