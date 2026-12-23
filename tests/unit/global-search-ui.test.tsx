import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DelimaApp } from "../../src/ui";
import type {
  GlobalSearchRequest,
  GlobalSearchResponseViewModel,
  DelimaActions,
  DelimaSignedInViewModel,
} from "../../src/ui";

afterEach(cleanup);

function actions(overrides: Partial<DelimaActions> = {}): DelimaActions {
  return {
    onLogin: vi.fn(),
    onLogout: vi.fn(),
    onNavigate: vi.fn(),
    onOpenConversation: vi.fn(),
    onDraftChange: vi.fn(),
    onSendMessage: vi.fn(),
    onRetryMessage: vi.fn(),
    onThemeChange: vi.fn(),
    ...overrides,
  };
}

function searchView(): DelimaSignedInViewModel {
  return {
    mode: "app",
    section: "chat",
    theme: "light",
    connection: { state: "connected" },
    profile: {
      displayName: "Alex Rivera",
      accountAddress: "@alex:example.org",
    },
    conversations: [
      {
        id: "design",
        name: "Design crew",
        kind: "group",
        participantNames: ["Alex Rivera", "Morgan Lee"],
        preview: "The launch plan is ready",
        updatedAt: 1_750_000_000_000,
      },
    ],
    activeConversationId: "design",
    activeConversation: {
      id: "design",
      name: "Design crew",
      participantNames: ["Alex Rivera", "Morgan Lee"],
      messages: [
        {
          id: "event-alpha",
          senderId: "@morgan:example.org",
          senderName: "Morgan Lee",
          body: "Morgan shared the alpha launch plan",
          timestamp: 1_750_000_000_000,
          attachment: {
            kind: "file",
            name: "Morgan-launch-plan.pdf",
            mimeType: "application/pdf",
            size: 1_024,
            mxcUrl: "mxc://example.org/plan",
          },
        },
      ],
      timelineState: "ready",
      historyState: "complete",
    },
    activity: [],
    settings: {
      notifications: {
        supported: true,
        permission: "granted",
        enabled: true,
      },
      security: {
        encryptedMessagingAvailable: true,
        deviceVerificationAvailable: false,
        secureHistoryRecoveryAvailable: false,
      },
    },
  };
}

describe("Global search UI", () => {
  it("shows grouped local suggestions immediately and debounces the unified provider", async () => {
    const onGlobalSearch = vi.fn(
      async (
        request: GlobalSearchRequest,
      ): Promise<GlobalSearchResponseViewModel> => {
        void request;
        return { results: [] };
      },
    );
    render(
      <DelimaApp
        view={searchView()}
        actions={actions({ onGlobalSearch })}
      />,
    );

    const search = screen.getByRole("combobox", { name: "Search" });
    fireEvent.change(search, { target: { value: "Morgan" } });

    const suggestions = screen.getByRole("listbox", {
      name: "Search suggestions",
    });
    expect(
      within(suggestions).getByRole("group", { name: "People" }),
    ).toBeInTheDocument();
    expect(
      within(suggestions).getByRole("group", { name: "Conversations" }),
    ).toBeInTheDocument();
    expect(
      within(suggestions).getByRole("group", { name: "Messages & files" }),
    ).toBeInTheDocument();
    expect(onGlobalSearch).not.toHaveBeenCalled();

    await waitFor(() => expect(onGlobalSearch).toHaveBeenCalledTimes(1));
    expect(onGlobalSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "Morgan",
        scope: "all",
        filters: {},
        limit: 18,
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("aborts stale requests and never renders their late results", async () => {
    const pending: Array<{
      request: GlobalSearchRequest;
      resolve(response: GlobalSearchResponseViewModel): void;
    }> = [];
    const onGlobalSearch = vi.fn(
      (request: GlobalSearchRequest) =>
        new Promise<GlobalSearchResponseViewModel>((resolve) => {
          pending.push({ request, resolve });
        }),
    );
    render(
      <DelimaApp
        view={searchView()}
        actions={actions({ onGlobalSearch })}
      />,
    );

    const search = screen.getByRole("combobox", { name: "Search" });
    fireEvent.change(search, { target: { value: "firstunique" } });
    await waitFor(() => expect(pending).toHaveLength(1));

    fireEvent.change(search, { target: { value: "secondunique" } });
    await waitFor(() => {
      expect(pending[0]?.request.signal.aborted).toBe(true);
      expect(pending).toHaveLength(2);
    });

    await act(async () => {
      pending[0]?.resolve({
        results: [
          {
            id: "@first:example.org",
            kind: "person",
            title: "First stale result",
            userId: "@first:example.org",
          },
        ],
      });
      pending[1]?.resolve({
        results: [
          {
            id: "@second:example.org",
            kind: "person",
            title: "Second current result",
            userId: "@second:example.org",
          },
        ],
      });
    });

    expect(
      await screen.findByRole("option", { name: /Second current result/ }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("option", { name: /First stale result/ }),
    ).toBeNull();
  });

  it("carries the query and focus into full search in the Teams theme", async () => {
    const onGlobalSearch = vi.fn(async (): Promise<GlobalSearchResponseViewModel> => ({ results: [] }));
    render(<DelimaApp view={{ ...searchView(), theme: "teams" }} actions={actions({ onGlobalSearch })} />);
    const topSearch = screen.getByRole("combobox", { name: "Search" });
    topSearch.focus();
    fireEvent.change(topSearch, { target: { value: "budget" } });
    fireEvent.keyDown(topSearch, { key: "Enter" });
    const dialog = screen.getByRole("dialog", { name: "Search Delima" });
    const fullSearch = within(dialog).getByRole("searchbox", { name: "Search Delima" });
    expect(fullSearch).toHaveValue("budget");
    expect(fullSearch).toHaveFocus();
    fireEvent.change(fullSearch, { target: { value: "budget report" } });
    expect(fullSearch).toHaveValue("budget report");
    await waitFor(() => expect(onGlobalSearch).toHaveBeenCalledWith(expect.objectContaining({ query: "budget report", limit: 60 })));
    fireEvent.click(within(dialog).getByRole("button", { name: "Close search" }));
    await waitFor(() => expect(topSearch).toHaveFocus());
    expect(topSearch).toHaveValue("budget report");
  });

  it("opens a focused full-search dialog with scopes, filters, status, and result routing", async () => {
    const onOpenConversation = vi.fn();
    const onOpenGlobalSearchResult = vi.fn();
    const onGlobalSearch = vi.fn(
      async (
        request: GlobalSearchRequest,
      ): Promise<GlobalSearchResponseViewModel> => {
        void request;
        return {
          results: [
            {
              id: "event-budget",
              kind: "message",
              title: "Morgan Lee",
              subtitle: "Design crew",
              snippet: "The project budget is ready",
              conversationId: "design",
              conversationName: "Design crew",
              messageId: "event-budget",
              timestamp: 1_750_000_000_000,
            },
          ],
          incomplete: true,
          indexStatus: {
            state: "indexing",
            progress: 0.45,
            message: "Indexing older encrypted messages in the background.",
          },
        };
      },
    );
    render(
      <DelimaApp
        view={searchView()}
        actions={actions({
          onGlobalSearch,
          onOpenConversation,
          onOpenGlobalSearchResult,
        })}
      />,
    );

    const search = screen.getByRole("combobox", { name: "Search" });
    fireEvent.change(search, { target: { value: "budget" } });
    fireEvent.keyDown(search, { key: "Enter" });

    const dialog = screen.getByRole("dialog", { name: "Search Delima" });
    expect(within(dialog).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "All",
      "Messages",
      "People",
      "Conversations",
      "Files",
    ]);

    fireEvent.change(within(dialog).getByLabelText("From"), {
      target: { value: "Morgan" },
    });
    fireEvent.change(within(dialog).getByLabelText("In"), {
      target: { value: "design" },
    });
    fireEvent.change(within(dialog).getByLabelText("Date"), {
      target: { value: "year" },
    });
    fireEvent.click(within(dialog).getByLabelText("Has attachment"));
    fireEvent.click(within(dialog).getByRole("tab", { name: "Messages" }));

    await waitFor(() => {
      const request = onGlobalSearch.mock.calls.at(-1)?.[0];
      expect(request).toEqual(
        expect.objectContaining({
          query: "budget",
          scope: "messages",
          filters: expect.objectContaining({
            from: "Morgan",
            conversationId: "design",
            since: expect.any(Number),
            hasAttachment: true,
          }),
          limit: 60,
          signal: expect.any(AbortSignal),
        }),
      );
    });

    expect(
      await within(dialog).findByText("Indexing message history · 45%"),
    ).toBeInTheDocument();
    const result = within(dialog).getByRole("button", {
      name: /Morgan Lee.*project budget is ready/i,
    });
    fireEvent.click(result);

    expect(onOpenGlobalSearchResult).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "message",
        conversationId: "design",
        messageId: "event-budget",
      }),
    );
    expect(onOpenConversation).not.toHaveBeenCalled();
  });

  it("uses arrow keys to select a quick result and falls back to opening its conversation", () => {
    const onOpenConversation = vi.fn();
    render(
      <DelimaApp
        view={searchView()}
        actions={actions({ onOpenConversation })}
      />,
    );

    const search = screen.getByRole("combobox", { name: "Search" });
    fireEvent.change(search, { target: { value: "Morgan" } });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(search).toHaveAttribute(
      "aria-activedescendant",
      "delima-search-result-0",
    );
    fireEvent.keyDown(search, { key: "Enter" });

    expect(onOpenConversation).toHaveBeenCalledWith("design", undefined);
  });

  it("keeps search open while a result is opening and prevents duplicate activation", async () => {
    let finishOpening: (() => void) | undefined;
    const onOpenGlobalSearchResult = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishOpening = resolve;
        }),
    );
    render(
      <DelimaApp
        view={searchView()}
        actions={actions({ onOpenGlobalSearchResult })}
      />,
    );

    const search = screen.getByRole("combobox", { name: "Search" });
    fireEvent.change(search, { target: { value: "Morgan" } });
    fireEvent.keyDown(search, { key: "Enter" });

    const dialog = screen.getByRole("dialog", { name: "Search Delima" });
    const result = within(dialog).getByRole("button", {
      name: /Morgan Lee.*Morgan shared the alpha launch plan/i,
    });
    fireEvent.click(result);
    fireEvent.click(result);

    expect(onOpenGlobalSearchResult).toHaveBeenCalledTimes(1);
    expect(result).toBeDisabled();
    expect(result).toHaveAttribute("aria-busy", "true");
    expect(within(dialog).getByRole("button", { name: "Close search" })).toBeDisabled();
    expect(screen.getByRole("dialog", { name: "Search Delima" })).toBeInTheDocument();

    await act(async () => finishOpening?.());
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Search Delima" })).toBeNull(),
    );
  });

  it("restores an actionable search surface when opening a result fails", async () => {
    const onOpenGlobalSearchResult = vi
      .fn<NonNullable<DelimaActions["onOpenGlobalSearchResult"]>>()
      .mockRejectedValueOnce(new Error("event context unavailable"))
      .mockResolvedValueOnce(undefined);
    render(
      <DelimaApp
        view={searchView()}
        actions={actions({ onOpenGlobalSearchResult })}
      />,
    );

    const search = screen.getByRole("combobox", { name: "Search" });
    fireEvent.change(search, { target: { value: "Morgan" } });
    fireEvent.keyDown(search, { key: "Enter" });

    const dialog = screen.getByRole("dialog", { name: "Search Delima" });
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: /Morgan Lee.*Morgan shared the alpha launch plan/i,
      }),
    );

    const failure = await within(dialog).findByRole("alert");
    expect(screen.getByRole("dialog", { name: "Search Delima" })).toBeInTheDocument();
    expect(within(dialog).getByRole("searchbox", { name: "Search Delima" })).toHaveValue(
      "Morgan",
    );
    expect(failure).toHaveTextContent("The result may have moved");

    fireEvent.click(within(failure).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Search Delima" })).toBeNull(),
    );
    expect(onOpenGlobalSearchResult).toHaveBeenCalledTimes(2);
  });

  it("links tabs to their panels and supports roving tab keyboard navigation", () => {
    render(<DelimaApp view={searchView()} actions={actions()} />);

    const search = screen.getByRole("combobox", { name: "Search" });
    fireEvent.change(search, { target: { value: "Morgan" } });
    fireEvent.keyDown(search, { key: "Enter" });

    const dialog = screen.getByRole("dialog", { name: "Search Delima" });
    const allTab = within(dialog).getByRole("tab", { name: "All" });
    const messagesTab = within(dialog).getByRole("tab", { name: "Messages" });
    const filesTab = within(dialog).getByRole("tab", { name: "Files" });
    const allPanel = within(dialog).getByRole("tabpanel", { name: "All" });

    for (const tab of within(dialog).getAllByRole("tab")) {
      const panelId = tab.getAttribute("aria-controls");
      const panel = panelId ? document.getElementById(panelId) : null;
      expect(panel).not.toBeNull();
      expect(panel).toHaveAttribute("aria-labelledby", tab.id);
    }
    expect(allTab).toHaveAttribute("aria-controls", allPanel.id);
    expect(allPanel).toHaveAttribute("aria-labelledby", allTab.id);
    expect(allTab).toHaveAttribute("tabindex", "0");
    expect(messagesTab).toHaveAttribute("tabindex", "-1");

    allTab.focus();
    fireEvent.keyDown(allTab, { key: "ArrowRight" });
    expect(messagesTab).toHaveFocus();
    expect(messagesTab).toHaveAttribute("aria-selected", "true");
    const messagesPanel = within(dialog).getByRole("tabpanel", {
      name: "Messages",
    });
    expect(messagesTab).toHaveAttribute("aria-controls", messagesPanel.id);
    expect(messagesPanel).toHaveAttribute("aria-labelledby", messagesTab.id);

    fireEvent.keyDown(messagesTab, { key: "End" });
    expect(filesTab).toHaveFocus();
    expect(filesTab).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(filesTab, { key: "Home" });
    expect(allTab).toHaveFocus();
    expect(allTab).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(allTab, { key: "ArrowLeft" });
    expect(filesTab).toHaveFocus();
    expect(filesTab).toHaveAttribute("aria-selected", "true");
  });
});
