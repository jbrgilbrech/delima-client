import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Timeline } from "../../src/ui/Timeline";
import { formatTime } from "../../src/ui/format";
import type { ConversationViewModel, MessageViewModel } from "../../src/ui/types";

function message(index: number, timestamp = Date.UTC(2026, 0, 1) + index * 60_000): MessageViewModel {
  return {
    id: `event-${index}`,
    senderId: "@morgan:example.org",
    senderName: "Morgan Lee",
    body: `Message ${index}`,
    timestamp,
  };
}

function conversation(
  messages: readonly MessageViewModel[],
  overrides: Partial<ConversationViewModel> = {},
): ConversationViewModel {
  return {
    id: "history-room",
    name: "History room",
    messages,
    timelineState: "ready",
    historyState: "complete",
    ...overrides,
  };
}

function installBrowserGeometry() {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    return window.setTimeout(() => callback(performance.now()), 0);
  });
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => window.clearTimeout(handle));
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
  Object.defineProperty(HTMLElement.prototype, "scrollTo", {
    configurable: true,
    value: vi.fn(),
  });
}

beforeEach(installBrowserGeometry);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Timeline long-history controls", () => {
  it("shows membership activity without message actions and breaks message grouping", () => {
    render(<Timeline conversation={conversation([message(1), { ...message(2), body: "Morgan joined the chat", isMembershipActivity: true }, message(3)])} onReply={vi.fn()} onMessageTools={vi.fn()} />);
    const activity = screen.getByText("Morgan joined the chat").parentElement!;
    expect(activity).toHaveAttribute("data-message-id", "event-2");
    expect(within(activity).queryByRole("button")).toBeNull();
    expect(screen.getByRole("article", { name: /Morgan Lee.*Message 3/ }).className).not.toContain("messageGrouped");
  });

  it("shows sender identity for incoming messages and omits it from outgoing rows", () => {
    const incoming = message(1);
    const outgoing = { ...message(2), senderId: "@me:example.org", senderName: "My Name", isOwn: true };
    render(<Timeline conversation={conversation([incoming, outgoing])} />);

    const received = screen.getByRole("article", { name: /Morgan Lee.*Message 1/ });
    const sent = screen.getByRole("article", { name: /My Name.*Message 2/ });
    expect(within(received).getByText("Morgan Lee")).toBeInTheDocument();
    expect(within(sent).queryByText("My Name")).not.toBeInTheDocument();
    expect(sent.querySelector('[class*="messageAvatar"]')).not.toBeInTheDocument();
    expect(sent.className).toContain("messageOwn");
    expect(within(sent).getByText("Message 2")).toBeInTheDocument();
  });

  it("shows one compact Teams-style seen state below an outgoing message", () => {
    render(
      <Timeline
        conversation={conversation([{
          ...message(1),
          senderId: "@me:example.org",
          senderName: "Me",
          isOwn: true,
          readBy: [
            { userId: "@morgan:example.org", name: "Morgan Lee" },
            { userId: "@taylor:example.org", name: "Taylor Kim" },
          ],
        }])}
        onRetryMessage={vi.fn()}
      />,
    );

    expect(screen.getByLabelText("Seen by Morgan Lee, Taylor Kim")).toHaveTextContent("Seen by 2");
  });

  it("adds public receipt times to the compact seen-state hover detail only when available", () => {
    const readAt = Date.UTC(2026, 0, 1, 16, 20);
    render(
      <Timeline
        conversation={conversation([{
          ...message(1),
          senderId: "@me:example.org",
          senderName: "Me",
          isOwn: true,
          readBy: [
            { userId: "@morgan:example.org", name: "Morgan Lee", readAt },
            { userId: "@taylor:example.org", name: "Taylor Kim" },
          ],
        }])}
        onRetryMessage={vi.fn()}
      />,
    );

    const receipt = screen.getByLabelText(
      `Seen by Morgan Lee · ${formatTime(readAt)}, Taylor Kim`,
    );
    expect(receipt).toHaveAttribute(
      "title",
      `Seen by Morgan Lee · ${formatTime(readAt)}, Taylor Kim`,
    );
  });

  it("follows an expanding decrypted message with the same ID only while at the bottom", () => {
    const messages = [message(1), { ...message(2), decryptionState: "loading" as const }];
    const { rerender } = render(<Timeline conversation={conversation(messages)} />);
    const log = screen.getByRole("log");
    let height = 900;
    let top = 600;
    Object.defineProperties(log, {
      clientHeight: { configurable: true, value: 300 },
      scrollHeight: { configurable: true, get: () => height },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (value: number) => { top = Math.min(value, height - 300); },
      },
    });
    fireEvent.scroll(log);
    height += 360;
    const decrypted = { ...message(2), body: "Decrypted text ".repeat(100) };
    rerender(<Timeline conversation={conversation([message(1), decrypted])} />);
    expect(log.scrollTop).toBe(960);

    // Even a small intentional scroll should stop following in-place changes.
    log.scrollTop -= 40;
    fireEvent.scroll(log);
    height += 200;
    rerender(<Timeline conversation={conversation([message(1), { ...decrypted, body: decrypted.body.repeat(2) }])} />);
    expect(log.scrollTop).toBe(920);
  });

  it("labels the return control with messages received after leaving the latest message", async () => {
    function Harness() {
      const [messages, setMessages] = useState(() => [message(1)]);
      return (
        <>
          <button
            type="button"
            onClick={() => setMessages((current) => [
              ...current,
              message(2),
              message(3),
              message(4),
            ])}
          >
            Append messages
          </button>
          <Timeline
            conversation={conversation(messages)}
            onRetryMessage={vi.fn()}
          />
        </>
      );
    }

    render(<Harness />);
    const log = screen.getByRole("log", { name: "Messages in History room" });
    Object.defineProperties(log, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, value: 100 },
    });
    log.scrollTop = 0;
    fireEvent.scroll(log);

    expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Append messages" }));

    await waitFor(() => expect(
      screen.getByRole("button", { name: "Jump to latest · 3 new messages" }),
    ).toHaveTextContent("3 new messages"));
  });

  it("centers the exact Activity target rather than only opening its room", async () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    render(
      <Timeline
        conversation={conversation([message(1), message(2)], { focusMessageId: "event-1" })}
        onRetryMessage={vi.fn()}
      />,
    );

    await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
    expect(document.querySelector('[data-message-id="event-1"]')).toBeInTheDocument();
  });

  it("does not declare an unresolved empty timeline to be a new conversation", () => {
    render(
      <Timeline
        conversation={conversation([], { historyState: "idle" })}
        onLoadOlder={vi.fn().mockResolvedValue(undefined)}
        onRetryMessage={vi.fn()}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("No recent messages loaded");
    expect(screen.getByRole("status")).toHaveTextContent(
      "Load earlier messages to continue",
    );
    expect(screen.getByRole("button", { name: "Load earlier messages" })).toBeInTheDocument();
    expect(screen.queryByText("Start the conversation")).toBeNull();
  });

  it("shows the new-conversation state only after history reaches its beginning", () => {
    render(
      <Timeline
        conversation={conversation([], { historyState: "complete" })}
        onLoadOlder={vi.fn()}
        onRetryMessage={vi.fn()}
      />,
    );

    expect(screen.getByText("Start the conversation")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load earlier messages" })).toBeNull();
  });

  it("uses read-only copy for an empty archived conversation", () => {
    render(
      <Timeline
        conversation={conversation([], {
          historyState: "complete",
          isReadOnly: true,
        })}
        onLoadOlder={vi.fn()}
        onRetryMessage={vi.fn()}
      />,
    );

    expect(screen.getByText("No retained messages")).toBeInTheDocument();
    expect(
      screen.getByText(
        "No messages are available in this archived conversation.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Start the conversation")).toBeNull();
    expect(screen.queryByText(/Messages you send/)).toBeNull();
  });

  it("uses a bounded message window with accessible earlier and newer expansion", async () => {
    const messages = Array.from({ length: 700 }, (_, index) => message(index));
    render(
      <Timeline
        conversation={conversation(messages)}
        onRetryMessage={vi.fn()}
      />,
    );

    expect(screen.getAllByRole("article")).toHaveLength(320);
    expect(screen.queryByText("Message 0")).toBeNull();
    expect(screen.getByText("Message 699")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show 160 earlier loaded messages" }));

    await waitFor(() => expect(screen.getByText("Message 220")).toBeInTheDocument());
    expect(screen.getAllByRole("article")).toHaveLength(320);
    expect(screen.queryByText("Message 699")).toBeNull();
    expect(screen.getByRole("button", { name: "Show 160 newer loaded messages" })).toBeInTheDocument();
  });

  it("automatically reveals loaded history near the top before requesting the server", async () => {
    const onLoadOlder = vi.fn();
    const messages = Array.from({ length: 700 }, (_, index) => message(index));
    render(
      <Timeline
        conversation={conversation(messages, { historyState: "idle" })}
        onLoadOlder={onLoadOlder}
        onRetryMessage={vi.fn()}
      />,
    );

    const log = screen.getByRole("log", { name: "Messages in History room" });
    fireEvent.scroll(log, { target: { scrollTop: 0 } });

    await waitFor(() => expect(screen.getByText("Message 220")).toBeInTheDocument());
    expect(onLoadOlder).not.toHaveBeenCalled();
  });

  it("requests another server page automatically when the loaded window reaches the top", async () => {
    const onLoadOlder = vi.fn().mockResolvedValue(undefined);
    render(
      <Timeline
        conversation={conversation(
          Array.from({ length: 20 }, (_, index) => message(index)),
          { historyState: "idle" },
        )}
        onLoadOlder={onLoadOlder}
        onRetryMessage={vi.fn()}
      />,
    );

    fireEvent.scroll(screen.getByRole("log", { name: "Messages in History room" }), {
      target: { scrollTop: 0 },
    });

    await waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(1));
  });

  it("preserves the visible message anchor when a server page is prepended", async () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute("role") === "log") {
        return { x: 0, y: 0, top: 0, right: 500, bottom: 120, left: 0, width: 500, height: 120, toJSON: () => ({}) };
      }
      if (this instanceof HTMLElement && this.dataset.messageId) {
        const rows = Array.from(this.parentElement?.querySelectorAll<HTMLElement>("[data-message-id]") ?? []);
        const top = rows.indexOf(this) * 24;
        return { x: 0, y: top, top, right: 500, bottom: top + 24, left: 0, width: 500, height: 24, toJSON: () => ({}) };
      }
      return originalRect.call(this);
    });

    function Harness() {
      const [messages, setMessages] = useState(() => Array.from({ length: 10 }, (_, offset) => message(offset + 10)));
      return (
        <Timeline
          conversation={conversation(messages, { historyState: "idle" })}
          onLoadOlder={() => {
            setMessages((current) => [
              ...Array.from({ length: 10 }, (_, index) => message(index)),
              ...current,
            ]);
          }}
          onRetryMessage={vi.fn()}
        />
      );
    }

    render(<Harness />);
    const log = screen.getByRole("log", { name: "Messages in History room" });
    log.scrollTop = 0;
    fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));

    await waitFor(() => expect(screen.getByText("Message 0")).toBeInTheDocument());
    expect(log.scrollTop).toBe(240);
  });

  it("can return to the newest bounded window after a prepend settles", async () => {
    function Harness() {
      const [messages, setMessages] = useState(() => (
        Array.from({ length: 320 }, (_, index) => message(index + 30))
      ));
      return (
        <Timeline
          conversation={conversation(messages, { historyState: "idle" })}
          onLoadOlder={async () => {
            setMessages((current) => [
              ...Array.from({ length: 30 }, (_, index) => message(index)),
              ...current,
            ]);
            await Promise.resolve();
          }}
          onRetryMessage={vi.fn()}
        />
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
    await waitFor(() => expect(screen.getByText("Message 0")).toBeInTheDocument());
    expect(screen.queryByText("Message 349")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Jump to latest" }));
    await waitFor(() => expect(screen.getByText("Message 349")).toBeInTheDocument());
    expect(screen.queryByText("Message 0")).toBeNull();
  });

  it("opens an accessible date dialog, jumps to a loaded day, and restores focus", async () => {
    const scrollIntoView = vi.mocked(HTMLElement.prototype.scrollIntoView);
    const onLoadOlder = vi.fn();
    const messages = [
      message(1, new Date(2023, 0, 10, 9).getTime()),
      message(2, new Date(2024, 5, 15, 9).getTime()),
      message(3, new Date(2024, 6, 20, 9).getTime()),
    ];
    render(
      <Timeline
        conversation={conversation(messages)}
        onLoadOlder={onLoadOlder}
        onRetryMessage={vi.fn()}
      />,
    );

    const opener = screen.getByRole("button", { name: "Go to date" });
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole("dialog", { name: "Go to date" });
    const dateInput = within(dialog).getByLabelText("Date");
    await waitFor(() => expect(dateInput).toHaveFocus());
    fireEvent.change(dateInput, { target: { value: "2024-06-15" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Go" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Go to date" })).toBeNull());
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
    expect(onLoadOlder).not.toHaveBeenCalled();

    fireEvent.click(opener);
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("pages repeatedly until an older selected date is available", async () => {
    const pageResolvers: Array<() => void> = [];
    const onLoadOlder = vi.fn(() => new Promise<void>((resolve) => pageResolvers.push(resolve)));
    const initialMessages = [
      message(20, new Date(2026, 0, 10, 9).getTime()),
      message(21, new Date(2026, 1, 10, 9).getTime()),
    ];
    const { rerender } = render(
      <Timeline
        conversation={conversation(initialMessages, { historyState: "idle" })}
        onLoadOlder={onLoadOlder}
        onRetryMessage={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Go to date" }));
    const dialog = screen.getByRole("dialog", { name: "Go to date" });
    fireEvent.change(within(dialog).getByLabelText("Date"), { target: { value: "2024-01-15" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Go" }));
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(1));

    const firstPage = [message(10, new Date(2025, 0, 10, 9).getTime()), ...initialMessages];
    rerender(
      <Timeline
        conversation={conversation(firstPage, { historyState: "idle" })}
        onLoadOlder={onLoadOlder}
        onRetryMessage={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("1 page loaded"));
    await act(async () => pageResolvers.shift()?.());
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(2));

    const targetMessage = message(5, new Date(2024, 0, 15, 9).getTime());
    rerender(
      <Timeline
        conversation={conversation([targetMessage, ...firstPage], { historyState: "idle" })}
        onLoadOlder={onLoadOlder}
        onRetryMessage={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    await waitFor(() => expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalled());
    await act(async () => pageResolvers.shift()?.());
  });

  it("cancels a beginning search after the in-flight page and can retry", async () => {
    let finishPage: (() => void) | undefined;
    const onLoadOlder = vi.fn(() => new Promise<void>((resolve) => {
      finishPage = resolve;
    }));

    render(
      <Timeline
        conversation={conversation(
          Array.from({ length: 10 }, (_, index) => message(index + 10)),
          { historyState: "idle" },
        )}
        onLoadOlder={onLoadOlder}
        onRetryMessage={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Go to date" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Go to date" })).getByRole("button", { name: "Beginning" }));
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("status")).toHaveTextContent("Finding the beginning");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("status")).toHaveTextContent("Stopping after the current page");
    expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled();
    await act(async () => finishPage?.());
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Search paused"));
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(2));
  });
});
