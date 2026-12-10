// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Avatar } from "../ui";
import { useTransport } from "./client";
import { type Transport, webTransport } from "./transport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

async function render(node: React.ReactNode): Promise<HTMLElement> {
  const host = document.createElement("div");
  root = createRoot(host);
  await act(async () => root?.render(node));
  return host;
}

function deferredTransport(): { transport: Transport; asked: string[]; resolve: (url: string) => Promise<void> } {
  const asked: string[] = [];
  let settle: ((url: string) => void) | null = null;
  const transport: Transport = {
    request: () => Promise.reject(new Error("unused")),
    stream: () => () => undefined,
    url: (path) => `https://server.test${path}`,
    blobUrl: (path) => {
      asked.push(path);
      return new Promise((resolve) => {
        settle = resolve;
      });
    },
  };
  const resolve = async (url: string) => {
    await act(async () => settle?.(url));
  };
  return { transport, asked, resolve };
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  useTransport(webTransport);
});

describe("Avatar with useAuthedSrc", () => {
  it("uses the API path as is on the web", async () => {
    const host = await render(<Avatar name="Ada Lovelace" src="/api/v1/people/1/photo" />);
    expect(host.querySelector("img")?.getAttribute("src")).toBe("/api/v1/people/1/photo");
  });

  it("shows initials until the desktop transport hands back an object URL", async () => {
    const { transport, asked, resolve } = deferredTransport();
    useTransport(transport);
    const host = await render(<Avatar name="Ada Lovelace" src="/api/v1/people/1/photo" />);
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toBe("AL");
    await resolve("blob:photo-1");
    expect(asked).toEqual(["/api/v1/people/1/photo"]);
    expect(host.querySelector("img")?.getAttribute("src")).toBe("blob:photo-1");
  });

  it("fetches a full URL to the server through the transport like its path", async () => {
    const { transport, asked, resolve } = deferredTransport();
    useTransport(transport);
    const host = await render(<Avatar name="Ada" src="https://server.test/api/v1/people/2/photo" />);
    await resolve("blob:photo-2");
    expect(asked).toEqual(["/api/v1/people/2/photo"]);
    expect(host.querySelector("img")?.getAttribute("src")).toBe("blob:photo-2");
  });

  it("leaves a full URL to the server alone on the web", async () => {
    useTransport({ ...webTransport, url: (path) => `https://server.test${path}` });
    const host = await render(<Avatar name="Ada" src="https://server.test/api/v1/people/2/photo" />);
    expect(host.querySelector("img")?.getAttribute("src")).toBe("https://server.test/api/v1/people/2/photo");
  });

  it("passes absolute and data URLs through without fetching", async () => {
    const { transport, asked } = deferredTransport();
    useTransport(transport);
    const host = await render(<Avatar name="Ada" src="https://cdn.test/a.png" />);
    expect(host.querySelector("img")?.getAttribute("src")).toBe("https://cdn.test/a.png");
    expect(asked).toEqual([]);
  });

  it("tries a failed photo again until one try works", async () => {
    vi.useFakeTimers();
    try {
      const asked: string[] = [];
      let fails = 2;
      useTransport({
        request: () => Promise.reject(new Error("unused")),
        stream: () => () => undefined,
        url: (path) => `https://server.test${path}`,
        blobUrl: (path) => {
          asked.push(path);
          if (fails > 0) {
            fails -= 1;
            return Promise.reject(new Error("503"));
          }
          return Promise.resolve("blob:photo-3");
        },
      });
      const host = await render(<Avatar name="Ada Lovelace" src="/chat/user_avatars/3.png" />);
      expect(host.textContent).toBe("AL");
      await act(async () => vi.advanceTimersByTime(999));
      expect(asked).toHaveLength(1);
      await act(async () => vi.advanceTimersByTime(1));
      expect(asked).toHaveLength(2);
      expect(host.querySelector("img")).toBeNull();
      await act(async () => vi.advanceTimersByTime(3000));
      expect(asked).toHaveLength(3);
      expect(host.querySelector("img")?.getAttribute("src")).toBe("blob:photo-3");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops trying after the last wait", async () => {
    vi.useFakeTimers();
    try {
      const asked: string[] = [];
      useTransport({
        request: () => Promise.reject(new Error("unused")),
        stream: () => () => undefined,
        url: (path) => `https://server.test${path}`,
        blobUrl: (path) => {
          asked.push(path);
          return Promise.reject(new Error("404"));
        },
      });
      const host = await render(<Avatar name="Ada Lovelace" src="/chat/user_avatars/4.png" />);
      for (const wait of [1000, 3000, 10000, 60_000]) await act(async () => vi.advanceTimersByTimeAsync(wait));
      expect(asked).toHaveLength(4);
      expect(host.textContent).toBe("AL");
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to initials without a photo", async () => {
    const host = await render(<Avatar name="Grace Hopper" src={null} />);
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toBe("GH");
  });
});
