// The call's one frame for the whole app.
// It never moves to another parent, since a moved iframe reloads and Jitsi would drop the call.
// On the Meetings page it lies over the page's stage.
// On other pages it waits off screen at its last size, and sound and video carry on.
import { useLayoutEffect, useRef } from "react";

import type { Call } from "./active";
import { coverStage } from "./stage";
import { framedJoin } from "./state";
import "./frame.css";

export default function CallFrame({ call, stage }: { call: Call; stage: HTMLElement | null }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const frame = box.current;
    if (!frame || !stage) return undefined;
    return coverStage(frame, stage);
  }, [stage]);
  const src = framedJoin(call.link.url);
  return (
    <div ref={box} className={stage ? "meet-frame" : "meet-frame meet-frame--away"} inert={!stage}>
      {/* oxlint-disable-next-line react/iframe-missing-sandbox -- the call runs on meet.<domain>, another origin already, and needs its own storage, camera and microphone */}
      <iframe
        key={src}
        className="meet-frame__call"
        title={`Call: ${call.title}`}
        src={src}
        allow="camera; microphone; display-capture; fullscreen; autoplay; clipboard-write"
        allowFullScreen
      />
    </div>
  );
}
