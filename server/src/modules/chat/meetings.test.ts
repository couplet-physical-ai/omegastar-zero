import { describe, expect, test } from "bun:test";

import { videoCallFields } from "./meetings.ts";

describe("meetings", () => {
  test("the_video_call_button_points_at_the_redirector_or_turns_off", () => {
    const on = videoCallFields("https://work.example.com/meet");
    expect(on.get("video_chat_provider")).toBe("1");
    expect(on.get("jitsi_server_url")).toBe('"https://work.example.com/meet"');
    const off = videoCallFields(null);
    expect(off.get("video_chat_provider")).toBe("0");
    expect(off.has("jitsi_server_url")).toBe(false);
  });
});
