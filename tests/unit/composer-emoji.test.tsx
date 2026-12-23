import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer } from "../../src/ui/Composer";

function setup() {
  const send = vi.fn();
  function Harness() {
    const [draft, setDraft] = useState("");
    return <Composer conversation={{ id: "room", name: "Team", messages: [], draft }} connectionState="connected" onDraftChange={setDraft} onSend={send} />;
  }
  render(<Harness />);
  return { input: screen.getByRole("textbox", { name: "Message Team" }), send };
}
afterEach(cleanup);

describe("composer emoji suggestions", () => {
  it("replaces the shortcode at the caret, preserving surrounding text and not sending", async () => {
    const { input, send } = setup();
    fireEvent.change(input, { target: { value: "Hello :thumbsup: team", selectionStart: 15, selectionEnd: 15 } });
    const list = await screen.findByRole("listbox", { name: "Emoji suggestions" });
    expect(within(list).getByRole("option", { selected: true })).toHaveTextContent(":thumbsup:");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("Hello 👍 team");
    expect(input).toHaveProperty("selectionStart", "Hello 👍".length);
    expect(send).not.toHaveBeenCalled();
  });
  it("navigates, selects with a click, and dismisses with Escape", async () => {
    const { input } = setup();
    fireEvent.change(input, { target: { value: ":smile" } });
    const list = await screen.findByRole("listbox", { name: "Emoji suggestions" });
    const options = within(list).getAllByRole("option");
    expect(options.length).toBeGreaterThan(1);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(options[1]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "Emoji suggestions" })).toBeNull();
    fireEvent.change(input, { target: { value: ":heart" } });
    const hearts = await screen.findByRole("listbox", { name: "Emoji suggestions" });
    const first = within(hearts).getAllByRole("option")[0];
    fireEvent.mouseDown(first);
    fireEvent.click(first);
    expect(input).not.toHaveValue(":heart");
    expect(input).toHaveFocus();
  });
  it("leaves URLs and unmatched shortcodes as normal text and supports Shift+Enter", async () => {
    const { input, send } = setup();
    fireEvent.change(input, { target: { value: "https://example.org" } });
    expect(screen.queryByRole("listbox", { name: "Emoji suggestions" })).toBeNull();
    fireEvent.change(input, { target: { value: ":zzzzzzunlikely" } });
    await waitFor(() => expect(screen.queryByRole("listbox", { name: "Emoji suggestions" })).toBeNull());
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(send).not.toHaveBeenCalled();
  });
});
