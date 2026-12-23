import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PeopleMenu } from "../../src/ui/PeopleMenu";
import type { ConversationViewModel, DelimaActions } from "../../src/ui/types";

const conversation: ConversationViewModel = { id: "!room:example.org", name: "Team", messages: [], participantCount: 3 };
const members = [
  { userId: "@ada:example.org", name: "Ada", membership: "join" as const, actions: ["kick" as const], canSetPower: false },
  { userId: "@grace:example.org", name: "Grace", membership: "join" as const, actions: [], canSetPower: false },
  { userId: "@invited:example.org", name: "Invited person", membership: "invite" as const, actions: [], canSetPower: false },
  { userId: "@banned:example.org", name: "Banned person", membership: "ban" as const, actions: [], canSetPower: false },
];
function setup(overrides: Partial<DelimaActions> = {}) {
  const actions = {
    onReadRoomModeration: vi.fn().mockResolvedValue({ members, canBan: false }),
    onModerateRoom: vi.fn().mockResolvedValue(undefined),
    onLeaveRoom: vi.fn().mockResolvedValue(undefined),
    onInviteUser: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as DelimaActions;
  render(<PeopleMenu conversation={conversation} currentUserId="@me:example.org" actions={actions} canManage />);
  fireEvent.click(screen.getByRole("button", { name: "People" }));
  return actions;
}
afterEach(cleanup);

describe("chat people menu", () => {
  it("loads the full roster and only offers removal where permitted", async () => {
    setup();
    expect(await screen.findByText("Ada")).toBeInTheDocument();
    expect(screen.getByText("You")).toBeInTheDocument();
    expect(screen.getByText("Invited")).toBeInTheDocument();
    expect(screen.queryByText("Banned person")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove Ada" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove Grace" })).not.toBeInTheDocument();
  });

  it("confirms removal and uses the selected account", async () => {
    const actions = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Remove Ada" }));
    expect(actions.onModerateRoom).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /^Remove$/ }));
    await waitFor(() => expect(actions.onModerateRoom).toHaveBeenCalledWith(conversation.id, { type: "kick", userId: "@ada:example.org" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Ada was removed.");
  });

  it("supports inviting an account and confirms leaving", async () => {
    const actions = setup();
    await screen.findByText("Ada");
    fireEvent.click(screen.getByRole("button", { name: "Add people" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Add people" }), { target: { value: "@new:example.org" } });
    fireEvent.click(screen.getByRole("button", { name: /Add account address/ }));
    await waitFor(() => expect(actions.onInviteUser).toHaveBeenCalledWith(conversation.id, "@new:example.org"));
    fireEvent.click(screen.getByRole("button", { name: "Leave chat" }));
    expect(actions.onLeaveRoom).not.toHaveBeenCalled();
    const panel = screen.getByRole("region", { name: "Chat people" });
    fireEvent.click(within(panel).getByRole("button", { name: /^Leave$/ }));
    await waitFor(() => expect(actions.onLeaveRoom).toHaveBeenCalledWith(conversation.id));
  });

  it("reports a roster error and retries", async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ members, canBan: false });
    setup({ onReadRoomModeration: read });
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t load people");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Ada")).toBeInTheDocument();
  });
});
