import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DelimaApp } from "../../src/ui";
import { SettingsView } from "../../src/ui/SettingsView";
import { UserPicker } from "../../src/ui/UserPicker";
import { MatrixGatewayError } from "../../src/matrix/errors";
import type { EncryptionTrustState } from "../../src/domain/encryption-trust";
import type {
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

function signedInView(overrides: Partial<DelimaSignedInViewModel> = {}): DelimaSignedInViewModel {
  return {
    mode: "app",
    section: "chat",
    theme: "light",
    connection: { state: "connected" },
    profile: { displayName: "Alex Rivera", accountAddress: "@alex:example.org" },
    conversations: [
      {
        id: "design",
        name: "Design crew",
        participantNames: ["Alex Rivera", "Morgan Lee"],
        preview: "The review is ready",
        updatedAt: Date.now(),
      },
    ],
    activeConversationId: "design",
    activeConversation: {
      id: "design",
      name: "Design crew",
      participantSummary: "2 participants",
      messages: [
        {
          id: "event-1",
          senderId: "@morgan:example.org",
          senderName: "Morgan Lee",
          body: "Review this link",
          segments: [
            { type: "link", text: "unsafe", href: "javascript:alert(1)" },
            { type: "text", text: " or " },
            { type: "link", text: "safe", href: "https://example.org/review" },
          ],
          timestamp: Date.now(),
        },
      ],
      draft: "",
      timelineState: "ready",
      historyState: "complete",
    },
    activity: [],
    settings: {
      notifications: { supported: true, permission: "granted", enabled: true },
      security: {
        encryptedMessagingAvailable: true,
        deviceVerificationAvailable: false,
        secureHistoryRecoveryAvailable: false,
      },
    },
    ...overrides,
  };
}

function trustState(
  assessment: EncryptionTrustState["assessment"],
): EncryptionTrustState {
  return {
    status: "action-required",
    assessment,
    changedAt: 1,
    revision: 1,
  };
}

function installAnimationFrame() {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    return window.setTimeout(() => callback(performance.now()), 0);
  });
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => window.clearTimeout(handle));
}

describe("Delima UI", () => {
  it("shows direct-chat availability on hover and keeps the member status in details", () => {
    const base = signedInView();
    render(
      <DelimaApp
        view={signedInView({
          conversations: [{
            ...base.conversations[0]!,
            presence: "available",
          }],
          activeConversation: {
            ...base.activeConversation!,
            participantCount: 2,
            participantNames: ["Morgan Lee"],
            membersComplete: true,
            presence: "available",
            participantPresence: [{
              userId: "@morgan:example.org",
              name: "Morgan Lee",
              state: "available",
              statusMessage: "Reviewing designs",
            }],
          },
        })}
        actions={actions({ onOpenConversationDetails: vi.fn() })}
      />,
    );

    expect(document.querySelector('[title="Design crew · Available"]')).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Conversation details" }));
    expect(screen.getByRole("dialog", { name: "Design crew" })).toHaveTextContent(
      "Reviewing designs",
    );
  });

  it("announces typing while composing and clears it on blur", () => {
    const onTypingChange = vi.fn();
    render(
      <DelimaApp
        view={signedInView()}
        actions={actions({ onTypingChange })}
      />,
    );

    const composer = screen.getByLabelText("Message Design crew");
    fireEvent.change(composer, { target: { value: "Checking in" } });
    fireEvent.blur(composer);

    expect(onTypingChange).toHaveBeenNthCalledWith(1, "design", true);
    expect(onTypingChange).toHaveBeenLastCalledWith("design", false);
  });

  it("normalizes a server address before sending login credentials", async () => {
    const onLogin = vi.fn().mockResolvedValue(undefined);
    render(
      <DelimaApp
        view={{
          mode: "auth",
          theme: "light",
          authentication: { state: "signed-out" },
        }}
        actions={actions({ onLogin })}
      />,
    );

    fireEvent.change(screen.getByLabelText("Server address"), { target: { value: "matrix.example.org/" } });
    fireEvent.change(screen.getByLabelText("Username or account address"), { target: { value: " alex " } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "not-logged" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => expect(onLogin).toHaveBeenCalledWith({
      serverAddress: "https://matrix.example.org",
      username: "alex",
      password: "not-logged",
    }));
  });

  it("uses the discovered homeserver before sending a password", async () => {
    const onLogin = vi.fn().mockResolvedValue(undefined);
    const onDiscoverLogin = vi.fn().mockResolvedValue({
      serverUrl: "https://matrix.example.org",
      passwordSupported: true,
      ssoSupported: false,
      providers: [],
    });
    render(<DelimaApp
      view={{ mode: "auth", theme: "light", authentication: { state: "signed-out" } }}
      actions={actions({ onLogin, onDiscoverLogin })}
    />);

    fireEvent.change(screen.getByLabelText("Server address"), { target: { value: "example.org" } });
    fireEvent.change(screen.getByLabelText("Username or account address"), { target: { value: "alex" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "fixture-password" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => expect(onLogin).toHaveBeenCalledWith({
      serverAddress: "https://matrix.example.org",
      username: "alex",
      password: "fixture-password",
    }));
    expect(screen.getByLabelText("Server address")).toHaveValue("https://matrix.example.org");
  });

  it("shows the current discovery failure instead of the previous sign-in code", async () => {
    const onDiscoverLogin = vi.fn().mockRejectedValue(
      new MatrixGatewayError("invalid-server", "This address did not expose Matrix sign-in.", true, 404, "HTTP_404"),
    );
    render(<DelimaApp
      view={{ mode: "auth", theme: "light", authentication: {
        state: "error", error: "Previous sign-in failed.", errorDetails: "unknown",
      } }}
      actions={actions({ onDiscoverLogin })}
    />);
    fireEvent.change(screen.getByLabelText("Server address"), { target: { value: "example.org" } });
    fireEvent.click(screen.getByRole("button", { name: "Find sign-in options" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("HTTP_404"));
    expect(screen.getByRole("alert")).toHaveTextContent("This address did not expose Matrix sign-in.");
    expect(screen.getByRole("alert")).not.toHaveTextContent("unknown");
  });

  it("opens unified search with Ctrl+K and keeps local conversation results instant", () => {
    const onOpenConversation = vi.fn();
    render(<DelimaApp view={signedInView()} actions={actions({ onOpenConversation })} />);

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const search = screen.getByRole("combobox", { name: "Search" });
    expect(search).toHaveFocus();
    fireEvent.change(search, { target: { value: "Morgan" } });
    const results = screen.getByRole("listbox", { name: "Search suggestions" });
    const conversations = within(results).getByRole("group", { name: "Conversations" });
    fireEvent.click(within(conversations).getByRole("option", { name: /Design crew/ }));

    expect(onOpenConversation).toHaveBeenCalledWith("design", undefined);
  });

  it("does not expose invitation controls for a read-only archived room", () => {
    installAnimationFrame();
    const view = signedInView();
    render(
      <DelimaApp
        view={signedInView({
          activeConversation: {
            ...view.activeConversation!,
            isReadOnly: true,
            participantCount: 2,
            participantNames: ["Morgan Lee", "Taylor Kim"],
            membersComplete: true,
            participantSummary: "2 current participants",
          },
        })}
        actions={actions({
          onOpenConversationDetails: vi.fn(),
          onInviteUser: vi.fn(),
        })}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Conversation details" }));
    const dialog = screen.getByRole("dialog", { name: "Design crew" });
    expect(
      within(dialog).queryByRole("heading", { name: "Invite someone" }),
    ).toBeNull();
    expect(within(dialog).queryByLabelText("Find a person")).toBeNull();
  });

  it("renders only validated message links as anchors", () => {
    render(<DelimaApp view={signedInView()} actions={actions()} />);

    const message = screen.getByRole("article", { name: /Morgan Lee/ });
    expect(within(message).queryByRole("link", { name: "unsafe" })).toBeNull();
    expect(within(message).getByRole("link", { name: "safe" })).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("loads inline image previews only after an explicit user request", async () => {
    const onLoadAttachment = vi.fn(
      () => new Promise<Blob>(() => {
        // Keep the request pending so this test never needs a browser object URL.
      }),
    );
    const baseConversation = signedInView().activeConversation!;
    render(
      <DelimaApp
        view={signedInView({
          activeConversation: {
            ...baseConversation,
            messages: ["image-1", "image-2"].map((id, index) => ({
              id,
              senderId: "@morgan:example.org",
              senderName: "Morgan Lee",
              body: `preview-${index + 1}.png`,
              timestamp: Date.now() + index,
              attachment: {
                kind: "image" as const,
                name: `preview-${index + 1}.png`,
                mimeType: "image/png",
                size: 512,
                mxcUrl: `mxc://example.org/${id}`,
              },
            })),
          },
        })}
        actions={actions({ onLoadAttachment })}
      />,
    );

    expect(screen.getAllByRole("button", { name: "Load preview" })).toHaveLength(2);
    expect(onLoadAttachment).not.toHaveBeenCalled();

    fireEvent.click(screen.getAllByRole("button", { name: "Load preview" })[0]!);
    await waitFor(() => expect(onLoadAttachment).toHaveBeenCalledTimes(1));
    expect(onLoadAttachment).toHaveBeenCalledWith(
      "design",
      "image-1",
      expect.any(AbortSignal),
    );
  });

  it("preserves multiline drafts and sends once on Enter", async () => {
    const onSendMessage = vi.fn().mockResolvedValue(undefined);

    function Harness() {
      const [draft, setDraft] = useState("");
      const view = signedInView({
        activeConversation: {
          ...signedInView().activeConversation!,
          messages: [],
          draft,
        },
      });
      return (
        <DelimaApp
          view={view}
          actions={actions({
            onDraftChange: (_conversationId, value) => setDraft(value),
            onSendMessage,
          })}
        />
      );
    }

    render(<Harness />);
    const composer = screen.getByRole("textbox", { name: "Message Design crew" });
    fireEvent.change(composer, { target: { value: "Line one\nLine two" } });
    fireEvent.keyDown(composer, { key: "Enter", shiftKey: true });
    expect(onSendMessage).not.toHaveBeenCalled();
    fireEvent.keyDown(composer, { key: "Enter" });

    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(1));
    expect(onSendMessage).toHaveBeenCalledWith(
      "design",
      "Line one\nLine two",
      undefined,
    );
    await waitFor(() => expect(composer).toHaveValue(""));
  });

  it("does not erase a new draft while an earlier send is pending", async () => {
    let finishSend: (() => void) | undefined;
    const onSendMessage = vi.fn(() => new Promise<void>((resolve) => { finishSend = resolve; }));

    function Harness() {
      const [draft, setDraft] = useState("");
      return (
        <DelimaApp
          view={signedInView({
            activeConversation: {
              ...signedInView().activeConversation!,
              messages: [],
              draft,
            },
          })}
          actions={actions({
            onDraftChange: (_conversationId, value) => setDraft(value),
            onSendMessage,
          })}
        />
      );
    }

    render(<Harness />);
    const composer = screen.getByRole("textbox", { name: "Message Design crew" });
    fireEvent.change(composer, { target: { value: "First message" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    fireEvent.change(composer, { target: { value: "A new thought" } });
    await act(async () => finishSend?.());

    expect(composer).toHaveValue("A new thought");
    expect(onSendMessage).toHaveBeenCalledTimes(1);
  });

  it("traps verification-dialog focus, closes on Escape, and restores its opener", async () => {
    installAnimationFrame();
    let finishVerification: (() => void) | undefined;
    const verificationFinished = new Promise<void>((resolve) => {
      finishVerification = resolve;
    });
    const onVerifyDevice = vi.fn(async (presentSas) => {
      await presentSas({ decimal: [1234, 5678, 9012] });
      await verificationFinished;
    });
    render(
      <SettingsView
        settings={{
          notifications: { supported: false, permission: "denied", enabled: false },
          security: {
            encryptedMessagingAvailable: true,
            deviceVerificationAvailable: true,
            secureHistoryRecoveryAvailable: true,
            trustState: trustState({
              cryptoAvailable: true,
              deviceTrust: "unverified",
              secureRecovery: "not-configured",
              keyBackup: "not-configured",
            }),
          },
        }}
        theme="light"
        onThemeChange={vi.fn()}
        onVerifyDevice={onVerifyDevice}
      />,
    );

    const opener = screen.getByRole("button", { name: "Approve from another device" });
    opener.focus();
    fireEvent.click(opener);

    const dialog = await screen.findByRole("dialog", { name: "Compare security codes" });
    const close = within(dialog).getByRole("button", { name: "Cancel verification" });
    const match = within(dialog).getByRole("button", { name: "They match" });
    await waitFor(() => expect(close).toHaveFocus());
    expect(document.body.style.overflow).toBe("hidden");

    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(match).toHaveFocus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(close).toHaveFocus();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Compare security codes" })).toBeNull());
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    expect(opener).toBeDisabled();
    expect(document.body).toHaveFocus();
    finishVerification?.();
    await waitFor(() => expect(opener).toHaveFocus());
    expect(opener).toBeEnabled();
    expect(document.body.style.overflow).toBe("");
  });

  it("offers a distinct incoming-device review even when this device is verified", async () => {
    let finishVerification: (() => void) | undefined;
    const onVerifyDevice = vi.fn(
      () => new Promise<void>((resolve) => { finishVerification = resolve; }),
    );
    render(
      <SettingsView
        settings={{
          notifications: { supported: false, permission: "denied", enabled: false },
          security: {
            encryptedMessagingAvailable: true,
            deviceVerificationAvailable: true,
            secureHistoryRecoveryAvailable: true,
            pendingDeviceVerification: { deviceId: "MY-LAPTOP" },
            trustState: trustState({
              cryptoAvailable: true,
              deviceTrust: "verified",
              secureRecovery: "ready",
              keyBackup: "ready",
            }),
          },
        }}
        theme="light"
        onThemeChange={vi.fn()}
        onVerifyDevice={onVerifyDevice}
      />,
    );

    const review = screen.getByRole("button", {
      name: "Review device request · MY-LAPTOP",
    });
    expect(screen.queryByRole("button", { name: "Approve from another device" })).toBeNull();
    fireEvent.click(review);

    expect(onVerifyDevice).toHaveBeenCalledTimes(1);
    expect(review).toBeDisabled();
    await act(async () => finishVerification?.());
    await waitFor(() => expect(review).toBeEnabled());
  });

  it("finishes missing key backup with an assessment-supported credential", async () => {
    const onRecoverSecureHistory = vi.fn().mockResolvedValue(undefined);
    render(
      <SettingsView
        settings={{
          notifications: { supported: false, permission: "denied", enabled: false },
          security: {
            encryptedMessagingAvailable: true,
            deviceVerificationAvailable: true,
            secureHistoryRecoveryAvailable: true,
            trustState: trustState({
              cryptoAvailable: true,
              deviceTrust: "verified",
              secureRecovery: "ready",
              keyBackup: "not-configured",
              recoveryMethods: ["passphrase"],
            }),
          },
        }}
        theme="light"
        onThemeChange={vi.fn()}
        onRecoverSecureHistory={onRecoverSecureHistory}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Finish key backup" }));
    const dialog = screen.getByRole("dialog", { name: "Finish key backup" });
    const passphrase = within(dialog).getByLabelText("Recovery passphrase");
    fireEvent.change(passphrase, { target: { value: "my secure passphrase" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Finish key backup" }));

    await waitFor(() => expect(onRecoverSecureHistory).toHaveBeenCalledWith(
      "passphrase",
      "my secure passphrase",
    ));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Finish key backup" })).toBeNull());
  });

  it("focuses the recovery secret and safely dismisses recovery dialogs", async () => {
    installAnimationFrame();
    render(
      <SettingsView
        settings={{
          notifications: { supported: false, permission: "denied", enabled: false },
          security: {
            encryptedMessagingAvailable: true,
            deviceVerificationAvailable: true,
            secureHistoryRecoveryAvailable: true,
            trustState: trustState({
              cryptoAvailable: true,
              deviceTrust: "verified",
              secureRecovery: "locked",
              keyBackup: "ready",
              recoveryMethods: ["recovery-key"],
            }),
          },
        }}
        theme="light"
        onThemeChange={vi.fn()}
        onRecoverSecureHistory={vi.fn()}
      />,
    );

    const opener = screen.getByRole("button", { name: "Use recovery key instead" });
    opener.focus();
    fireEvent.click(opener);

    const dialog = screen.getByRole("dialog", { name: "Unlock secure history" });
    await waitFor(() => expect(within(dialog).getByRole("textbox", { name: "Recovery key" })).toHaveFocus());
    expect(document.body.style.overflow).toBe("hidden");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Unlock secure history" })).toBeNull();
    await waitFor(() => expect(opener).toHaveFocus());
    expect(document.body.style.overflow).toBe("");
  });

  it("keeps the short unlock request stable while its credential is in use", async () => {
    installAnimationFrame();
    let finishRecovery: (() => void) | undefined;
    const onRecoverSecureHistory = vi.fn(
      () => new Promise<void>((resolve) => { finishRecovery = resolve; }),
    );
    const onInterruptEncryptionTrust = vi.fn(() => finishRecovery?.());
    render(
      <SettingsView
        settings={{
          notifications: { supported: false, permission: "denied", enabled: false },
          security: {
            encryptedMessagingAvailable: true,
            deviceVerificationAvailable: true,
            secureHistoryRecoveryAvailable: true,
            trustState: trustState({
              cryptoAvailable: true,
              deviceTrust: "verified",
              secureRecovery: "locked",
              keyBackup: "ready",
              recoveryMethods: ["recovery-key"],
            }),
          },
        }}
        theme="light"
        onThemeChange={vi.fn()}
        onRecoverSecureHistory={onRecoverSecureHistory}
        onInterruptEncryptionTrust={onInterruptEncryptionTrust}
      />,
    );

    const opener = screen.getByRole("button", { name: "Use recovery key instead" });
    fireEvent.click(opener);
    const dialog = screen.getByRole("dialog", { name: "Unlock secure history" });
    const credential = within(dialog).getByRole("textbox", { name: "Recovery key" });
    fireEvent.change(credential, { target: { value: "private recovery key" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Unlock history" }));

    const cancel = await within(dialog).findByRole("button", { name: "Cancel" });
    expect(cancel).toBeDisabled();
    expect(credential).toBeDisabled();
    expect(credential).toHaveValue("");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Unlock secure history" })).toBe(dialog);
    expect(onInterruptEncryptionTrust).not.toHaveBeenCalled();
    expect(onRecoverSecureHistory).toHaveBeenCalledTimes(1);
    await act(async () => finishRecovery?.());
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Unlock secure history" })).toBeNull());
  });

  it("announces recovery failures inside the dialog and clears the submitted secret", async () => {
    installAnimationFrame();
    const onRecoverSecureHistory = vi.fn().mockRejectedValue(
      new Error("private SDK failure detail"),
    );
    render(
      <SettingsView
        settings={{
          notifications: { supported: false, permission: "denied", enabled: false },
          security: {
            encryptedMessagingAvailable: true,
            deviceVerificationAvailable: true,
            secureHistoryRecoveryAvailable: true,
            trustState: trustState({
              cryptoAvailable: true,
              deviceTrust: "verified",
              secureRecovery: "locked",
              keyBackup: "ready",
              recoveryMethods: ["recovery-key"],
            }),
          },
        }}
        theme="light"
        onThemeChange={vi.fn()}
        onRecoverSecureHistory={onRecoverSecureHistory}
        onInterruptEncryptionTrust={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Use recovery key instead" }));
    const dialog = screen.getByRole("dialog", { name: "Unlock secure history" });
    const credential = within(dialog).getByRole("textbox", { name: "Recovery key" });
    fireEvent.change(credential, { target: { value: "never retain this secret" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Unlock history" }));

    const error = await within(dialog).findByRole("alert");
    expect(error).toHaveTextContent(
      "That recovery secret didn’t unlock your history. Check it and try again.",
    );
    expect(error).not.toHaveTextContent("private SDK failure detail");
    expect(credential).toBeEnabled();
    expect(credential).toHaveValue("");
    expect(screen.getByRole("dialog", { name: "Unlock secure history" })).toBe(dialog);
  });

  it("exposes people-search actions as buttons in a semantic list", () => {
    const onSelect = vi.fn();
    render(<UserPicker label="People" onSelect={onSelect} />);

    fireEvent.change(screen.getByRole("searchbox", { name: "People" }), {
      target: { value: "@maya:example.org" },
    });

    const results = screen.getByRole("list", { name: "People search results" });
    const add = within(results).getByRole("button", { name: /Add account address/u });
    expect(screen.queryByRole("listbox", { name: "People" })).toBeNull();
    fireEvent.click(add);
    expect(onSelect).toHaveBeenCalledWith({ userId: "@maya:example.org" });
  });
});
