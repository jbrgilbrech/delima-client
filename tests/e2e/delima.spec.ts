import { expect, test, type Page } from "@playwright/test";

const DEMO_SERVER = "https://matrix.example.com";
const DEMO_USERNAME = "alex";
const DEMO_PASSWORD = "demo-password";

async function openDelima(page: Page): Promise<void> {
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: /Welcome back|Chat/ }),
  ).toBeVisible();
}

async function signIn(page: Page): Promise<void> {
  await openDelima(page);
  await page.getByLabel("Server address").fill(DEMO_SERVER);
  await page.getByLabel("Username or account address").fill(DEMO_USERNAME);
  await page.getByLabel("Password").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Chat" })).toBeVisible();
  await expect(page.getByText("Connected", { exact: true })).toBeVisible();
}

function conversationOption(page: Page, name: string) {
  return page
    .getByRole("listbox", { name: "Conversations" })
    .getByRole("option", { name: new RegExp(`^${name}(?:,|$)`) });
}

function composer(page: Page, conversationName: string) {
  return page.getByRole("textbox", {
    name: `Message ${conversationName}`,
  });
}

async function delimaStoreCounts(page: Page): Promise<Record<string, number>> {
  return page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("delima-matrix-client");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    const storeNames = [
      "sessions",
      "drafts",
      "conversations",
      "timelines",
      "metadata",
    ].filter((name) => database.objectStoreNames.contains(name));
    const transaction = database.transaction(storeNames, "readonly");
    const entries = await Promise.all(
      storeNames.map(
        (name) =>
          new Promise<readonly [string, number]>((resolve, reject) => {
            const request = transaction.objectStore(name).count();
            request.onerror = () => reject(request.error);
            request.onsuccess = () => resolve([name, request.result] as const);
          }),
      ),
    );
    database.close();
    return Object.fromEntries(entries);
  });
}

test("authentication restores a controlled session and loads its conversations", async ({
  page,
}) => {
  await test.step("1. Login validates the server address and signs in successfully", async () => {
    await openDelima(page);
    await expect(page.getByLabel("Server address")).toHaveValue("");
    await expect(page.getByLabel("Username or account address")).toHaveValue("");
    await expect(page.getByLabel("Password")).toHaveValue("");
    await page.getByLabel("Server address").fill("http://matrix.example.com");
    await page.getByLabel("Username or account address").fill(DEMO_USERNAME);
    await page.getByLabel("Password").fill(DEMO_PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();

    await expect(page.getByRole("alert")).toContainText(
      "Use HTTPS unless the server is running on this device.",
    );
    await expect(page.getByLabel("Server address")).toBeFocused();

    await page.getByLabel("Server address").fill(DEMO_SERVER);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("heading", { name: "Chat" })).toBeVisible();
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
  });

  await test.step("2. Session restoration returns to the signed-in shell after reload", async () => {
    await page.reload();
    await expect(page.getByRole("heading", { name: "Chat" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Welcome back" })).toHaveCount(0);
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
  });

  await test.step("3. Room-list loading renders the controlled workspace", async () => {
    const list = page.getByRole("listbox", { name: "Conversations" });
    await expect(list).toBeVisible();
    await expect(list.getByRole("option")).toHaveCount(4);
    await expect(conversationOption(page, "Product design")).toBeVisible();
    await expect(conversationOption(page, "Operations")).toBeVisible();
    await expect(conversationOption(page, "Jordan Lee")).toBeVisible();
    await expect(conversationOption(page, "Launch readiness")).toBeVisible();
  });

  await test.step("4. Opening a conversation updates the timeline and composer", async () => {
    await conversationOption(page, "Jordan Lee").click();
    await expect(
      page.getByRole("heading", { name: /Jordan Lee/ }),
    ).toBeVisible();
    await expect(
      page.getByRole("log", { name: "Messages in Jordan Lee" }),
    ).toContainText("That works for me — thank you.");
    await expect(page.getByLabel("Seen by Jordan Lee")).toContainText("Seen");
    await expect(composer(page, "Jordan Lee")).toBeVisible();
  });
});

test("messages reconcile, failed sends retry, and drafts survive navigation", async ({
  page,
}) => {
  await signIn(page);

  await test.step("5. Sending a message with Enter reconciles the optimistic state", async () => {
    const body = "Playwright sent this message";
    await composer(page, "Product design").fill(body);
    await composer(page, "Product design").press("Enter");

    const message = page.getByRole("article").filter({ hasText: body });
    await expect(message).toBeVisible();
    await expect(message.getByText("Sending", { exact: true })).toHaveCount(0);
    await expect(composer(page, "Product design")).toHaveValue("");
  });

  await test.step("6. A failed message exposes Retry and succeeds without duplication", async () => {
    const body = "Needs retry from Playwright";
    await composer(page, "Product design").fill(body);
    await composer(page, "Product design").press("Enter");

    const message = page.getByRole("article").filter({ hasText: body });
    await expect(message.getByText("Failed to send", { exact: true })).toBeVisible();
    await message.getByRole("button", { name: "Retry" }).click();
    await expect(message.getByText("Failed to send", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("article").filter({ hasText: body })).toHaveCount(1);
  });

  await test.step("7. Switching conversations does not lose an unfinished draft", async () => {
    const draft = "Draft kept while switching conversations";
    await conversationOption(page, "Jordan Lee").click();
    await composer(page, "Jordan Lee").fill(draft);

    await conversationOption(page, "Operations").click();
    await expect(composer(page, "Operations")).toHaveValue("");
    await conversationOption(page, "Jordan Lee").click();
    await expect(composer(page, "Jordan Lee")).toHaveValue(draft);
  });

  await test.step("8. Reloading restores both the active conversation and its draft", async () => {
    const draft = "Draft kept while switching conversations";
    await expect
      .poll(async () => (await delimaStoreCounts(page)).drafts)
      .toBeGreaterThanOrEqual(1);
    await page.reload();

    await expect(
      page.getByRole("heading", { name: /Jordan Lee/ }),
    ).toBeVisible();
    await expect(composer(page, "Jordan Lee")).toHaveValue(draft);
  });
});

test("offline state reconnects and Activity opens the referenced conversation", async ({
  context,
  page,
}) => {
  await signIn(page);

  await test.step("9. Offline behavior keeps cached content and editable drafts available", async () => {
    await context.setOffline(true);
    await expect(page.getByText("You’re offline", { exact: true }).first()).toBeVisible();
    await expect(
      page.getByRole("listbox", { name: "Conversations" }),
    ).toBeVisible();
    await composer(page, "Product design").fill("Editable while offline");
    await expect(composer(page, "Product design")).toHaveValue(
      "Editable while offline",
    );
  });

  await test.step("10. Reconnection automatically returns to an accurate Connected state", async () => {
    await context.setOffline(false);
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
    await expect(page.getByText("You’re offline", { exact: true })).toHaveCount(0);
    await expect(composer(page, "Product design")).toHaveValue(
      "Editable while offline",
    );
  });

  await test.step("13. Opening an Activity item navigates to its conversation", async () => {
    await page.getByRole("button", { name: /Activity/ }).click();
    await expect(page.getByRole("heading", { name: "Activity" })).toBeVisible();
    await page
      .getByRole("button", { name: /4 unread messages.*Operations/ })
      .click();
    await expect(page.getByRole("heading", { name: "Operations" })).toBeVisible();
    await expect(
      page.getByRole("log", { name: "Messages in Operations" }),
    ).toContainText("The incident review starts at 2:30.");
  });
});

test("keyboard navigation, global search, and appearance settings work end to end", async ({
  page,
}) => {
  await signIn(page);

  await test.step("11. Keyboard-only navigation reaches rail, list, timeline, and composer", async () => {
    const chatNavigation = page.getByRole("button", {
      name: "Chat",
      exact: true,
    });
    const activityNavigation = page.getByRole("button", { name: /Activity/ });

    await chatNavigation.focus();
    await chatNavigation.press("ArrowUp");
    await expect(activityNavigation).toBeFocused();
    await activityNavigation.press("Enter");
    await expect(page.getByRole("heading", { name: "Activity" })).toBeVisible();

    await activityNavigation.press("ArrowDown");
    await expect(chatNavigation).toBeFocused();
    await chatNavigation.press("Enter");
    await expect(page.getByRole("heading", { name: "Chat" })).toBeVisible();

    const product = conversationOption(page, "Product design");
    const operations = conversationOption(page, "Operations");
    await product.focus();
    await product.press("ArrowDown");
    await expect(operations).toBeFocused();
    await operations.press("Enter");
    await expect(page.getByRole("heading", { name: "Operations" })).toBeVisible();

    const timeline = page.getByRole("log", { name: "Messages in Operations" });
    await timeline.focus();
    await timeline.press("ArrowDown");
    await expect(timeline.getByRole("article").first()).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(composer(page, "Operations")).toBeFocused();

    await page.keyboard.type("Keyboard line one");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("line two");
    await expect(composer(page, "Operations")).toHaveValue(
      "Keyboard line one\nline two",
    );
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("article").filter({ hasText: "Keyboard line one" }),
    ).toBeVisible();
  });

  await test.step("12. The global-search shortcut finds and opens a conversation", async () => {
    await page.keyboard.press("Control+K");
    const search = page.getByRole("combobox", {
      name: "Search",
      exact: true,
    });
    await expect(search).toBeFocused();
    await search.fill("Jordan");

    const results = page.getByRole("listbox", {
      name: "Search suggestions",
    });
    const topResult = results.getByRole("option").first();
    await expect(topResult.getByText("Jordan Lee", { exact: true }).first()).toBeVisible();
    await search.press("ArrowDown");
    await expect(topResult).toHaveAttribute("aria-selected", "true");
    await search.press("Enter");
    await expect(page.getByRole("heading", { name: /Jordan Lee/ })).toBeVisible();
  });

  await test.step("13. Full search scopes and filters find a file in another encrypted chat", async () => {
    await page.keyboard.press("Control+K");
    const search = page.getByRole("combobox", {
      name: "Search",
      exact: true,
    });
    await search.fill("incident checklist");
    await page
      .getByRole("button", {
        name: "See all results for “incident checklist”",
      })
      .click();

    const dialog = page.getByRole("dialog", { name: "Search Delima" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("tab", { name: "Files" }).click();
    await dialog
      .locator("label")
      .filter({ hasText: /^In/u })
      .locator("select")
      .selectOption("!operations:delima.local");
    const attachmentFilter = dialog
      .locator("label")
      .filter({ hasText: "Has attachment" });
    await attachmentFilter.click();
    await expect(
      attachmentFilter.getByRole("checkbox"),
    ).toBeChecked();
    const file = dialog
      .getByRole("tabpanel", { name: "Files", exact: true })
      .getByRole("button", { name: /incident-review-checklist\.pdf/ });
    await expect(file).toBeVisible();
    await file.click();
    await expect(page.getByRole("heading", { name: /Operations/ })).toBeVisible();
    await expect(
      page.getByRole("article").filter({
        hasText: "incident-review-checklist.pdf",
      }),
    ).toBeVisible();
  });

  await test.step("14. Theme switching applies immediately and persists across reload", async () => {
    await page.keyboard.press("Control+,");
    await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
    const lightTheme = page.getByRole("radio", { name: /Light/ });
    await lightTheme.focus();
    await lightTheme.press("Space");
    await expect(lightTheme).toBeChecked();
    await expect(page.locator('html[data-theme="light"]')).toBeVisible();

    await page.reload();
    await expect(page.locator('html[data-theme="light"]')).toBeVisible();
  });
});

test("logout removes the local account session and account-scoped data", async ({
  page,
}) => {
  await signIn(page);
  await conversationOption(page, "Jordan Lee").click();
  await composer(page, "Jordan Lee").fill("Remove this local draft on logout");
  await expect
    .poll(async () => (await delimaStoreCounts(page)).drafts)
    .toBeGreaterThanOrEqual(1);

  const beforeLogout = await delimaStoreCounts(page);
  expect(beforeLogout.sessions).toBe(1);
  expect(beforeLogout.drafts).toBeGreaterThanOrEqual(1);

  await test.step("15. Logout returns to the sign-in screen", async () => {
    await page.getByRole("button", { name: "Open account menu" }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  });

  await test.step("16. Local-session cleanup removes account data and prevents restoration", async () => {
    await expect
      .poll(() => delimaStoreCounts(page))
      .toMatchObject({
        sessions: 0,
        drafts: 0,
        conversations: 0,
        timelines: 0,
      });

    await page.reload();
    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Chat" })).toHaveCount(0);
  });
});

test("Stage 2 message actions are immediate, reversible, and keyboard reachable", async ({
  page,
}) => {
  await signIn(page);

  const source = page.locator('[data-message-id="$design-5"]');
  await source.focus();
  await source.press("F10");
  const replyAction = source.getByRole("button", { name: "Reply", exact: true });
  await expect(replyAction).toBeFocused();
  await replyAction.press("Enter");
  await expect(page.getByText("Replying to Theo Brooks")).toBeVisible();

  const replyBody = "Reply workflow checked end to end";
  await composer(page, "Product design").fill(replyBody);
  await composer(page, "Product design").press("Enter");
  const reply = page.getByRole("article").filter({ hasText: replyBody });
  await expect(reply).toContainText("I added the final keyboard notes.");
  const replyId = await reply.getAttribute("data-message-id");
  expect(replyId).toBeTruthy();

  await source
    .getByRole("button", { name: /👍, 2 reactions, reacted by you/u })
    .click();
  await expect(
    source.getByRole("button", { name: /👍, 1 reaction$/u }),
  ).toBeVisible();
  await source.hover();
  await source.getByRole("button", { name: "Add reaction" }).click();
  await source.getByRole("menuitem", { name: "React with 👀" }).click();
  await expect(
    source.getByRole("button", { name: /👀, 1 reaction, reacted by you/u }),
  ).toBeVisible();

  const own = page.locator('[data-message-id="$design-3"]');
  const ownId = await own.getAttribute("data-message-id");
  expect(ownId).toBeTruthy();
  await own.hover();
  await own.getByRole("button", { name: "Edit message" }).click();
  const edit = own.getByRole("textbox", { name: "Edit message" });
  await edit.fill("The updated hierarchy is ready for handoff.");
  await own.getByRole("button", { name: "Save" }).click();
  const editedOwn = page.locator(`[data-message-id="${ownId}"]`);
  await expect(editedOwn).toContainText("The updated hierarchy is ready for handoff.");
  await expect(editedOwn).toContainText("(edited)");

  const sentReply = page.locator(`[data-message-id="${replyId}"]`);
  await sentReply.hover();
  await sentReply.getByRole("button", { name: "Delete message" }).click();
  await sentReply.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(sentReply).toContainText("This message was removed.");

  await source.focus();
  await source.press("F10");
  await expect(source.getByRole("button", { name: "Reply", exact: true })).toBeFocused();
});

test("Unicode emoji, GIF attachments, and theme preferences work together", async ({ page }) => {
  await signIn(page);
  const draft = composer(page, "Product design");
  await draft.fill("Well done");
  await page.getByRole("button", { name: "Insert emoji" }).click();
  const picker = page.getByRole("dialog", { name: "Insert emoji" });
  await picker.getByRole("searchbox", { name: "Search emoji" }).fill("party popper");
  await picker.getByRole("button", { name: "party popper", exact: true }).click();
  await expect(draft).toHaveValue("Well done🎉");

  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Attach an animated GIF" }).click();
  await (await chooser).setFiles({
    name: "party.gif",
    mimeType: "image/gif",
    buffer: Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"),
  });
  await page.getByRole("button", { name: "Send attachment" }).click();
  const message = page.getByRole("article").filter({ hasText: "Well done🎉" });
  await message.getByRole("button", { name: "Load preview" }).click();
  await expect(message.getByRole("img", { name: "party.gif" })).toBeVisible();

  await page.keyboard.press("Control+,");
  await page.getByText("Ocean", { exact: true }).click();
  await expect(page.getByRole("radio", { name: /Ocean/u })).toBeChecked();
  await page.reload();
  await expect(page.locator('html[data-theme="ocean"]')).toBeVisible();
});

test("Stage 2 attachments, people search, invitations, and room controls work together", async ({
  page,
}) => {
  await signIn(page);

  await page.locator('input[type="file"]').setInputFiles({
    name: "release-checklist.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("release checklist\n- verify rollout\n"),
  });
  await composer(page, "Product design").fill("Release checklist for review");
  await page.getByRole("button", { name: "Send attachment" }).click();
  const attachment = page
    .getByRole("article")
    .filter({ hasText: "Release checklist for review" });
  await expect(attachment).toContainText("release-checklist.txt");
  const downloadPromise = page.waitForEvent("download");
  await attachment
    .getByRole("button", { name: "Download release-checklist.txt" })
    .click();
  expect((await downloadPromise).suggestedFilename()).toBe(
    "release-checklist.txt",
  );

  await page.getByRole("button", { name: "New conversation" }).click();
  const createDialog = page.getByRole("dialog", { name: "New conversation" });
  await createDialog.getByRole("searchbox", { name: "People" }).fill("Maya");
  await createDialog.getByRole("button", { name: /Maya Chen/u }).click();
  await createDialog
    .getByRole("button", { name: "Create conversation" })
    .click();
  await expect(page.getByRole("heading", { name: /Maya Chen/u })).toBeVisible();

  await page.getByRole("button", { name: "Conversation details" }).click();
  let details = page.getByRole("dialog", { name: "Maya Chen" });
  await details.getByRole("radio", { name: /Muted/u }).check();
  await details.getByRole("searchbox", { name: "Find a person" }).fill("Marcus");
  await details.getByRole("button", { name: /Marcus Webb/u }).click();
  await expect(details).toContainText("Invitation sent to Marcus Webb.");
  await details.getByRole("button", { name: "Done" }).click();

  await page.getByRole("button", { name: "Conversation details" }).click();
  details = page.getByRole("dialog", { name: "Maya Chen" });
  await expect(details.getByRole("radio", { name: /Muted/u })).toBeChecked();
  await details.getByRole("button", { name: "Done" }).click();

  await page.getByRole("button", { name: /Activity/u }).click();
  await page.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: /Customer research/u }),
  ).toBeVisible();
  await expect(conversationOption(page, "Customer research")).toBeVisible();
});

test("Stage 2 notification and encrypted-account setup is explicit and secret-safe", async ({
  context,
  page,
}) => {
  await context.addInitScript(() => {
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: {
        permission: "granted",
        requestPermission: async () => "granted",
      },
    });
  });
  await openDelima(page);
  expect(await page.evaluate(() => Notification.permission)).toBe("granted");
  await page.getByLabel("Server address").fill(DEMO_SERVER);
  await page.getByLabel("Username or account address").fill(DEMO_USERNAME);
  await page.getByLabel("Password").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Chat" })).toBeVisible();
  await page.getByRole("button", { name: "Settings", exact: true }).click();

  const notificationToggle = page.getByRole("switch", {
    name: /Conversation notifications/u,
  });
  await expect(notificationToggle).toBeChecked();
  await page.getByText("Mentions only", { exact: true }).click();
  await expect(page.getByRole("radio", { name: /Mentions only/u })).toBeChecked();
  await page.getByText("Quiet hours", { exact: true }).click();
  await expect(page.getByRole("switch", { name: /Quiet hours/u })).toBeChecked();

  await expect(page.getByText("End-to-end encryption", { exact: true })).toBeVisible();
  await expect(page.getByText("Device approval", { exact: true })).toBeVisible();
  await expect(page.getByText("Recovery and key backup", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Approve from another device" }).click();
  const sasDialog = page.getByRole("dialog", { name: "Compare security codes" });
  await expect(sasDialog.getByLabel(/Security code/u)).toBeVisible();
  await expect(sasDialog.locator("b")).toHaveCount(7);
  await sasDialog.getByRole("button", { name: "They match" }).click();
  await expect(page.getByText("Verified by your encrypted account identity.")).toBeVisible();

  await page.getByRole("button", { name: "Set up secure recovery" }).click();
  const recoveryDialog = page.getByRole("dialog", { name: "Save your recovery key" });
  const recoveryKey = (
    await recoveryDialog
      .getByRole("status", { name: "Recovery key", exact: true })
      .textContent()
  )?.trim();
  expect(recoveryKey).toBeTruthy();
  await expect(
    recoveryDialog.getByRole("button", { name: "Finish setup" }),
  ).toBeDisabled();
  const downloadPromise = page.waitForEvent("download");
  await recoveryDialog.getByRole("button", { name: "Save as file" }).click();
  expect((await downloadPromise).suggestedFilename()).toMatch(/delima-recovery-key/i);
  await recoveryDialog
    .getByRole("checkbox", { name: /I saved this recovery key/u })
    .check();
  await recoveryDialog.getByRole("button", { name: "Finish setup" }).click();
  await expect(page.getByText("This device is ready")).toBeVisible();
  await expect(
    page.getByText(
      "The backup key is unlocked. Older messages decrypt on demand as you browse.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(page.getByText(recoveryKey!, { exact: true })).toHaveCount(0);
  expect(
    await page.evaluate(() => Object.values(localStorage).join("\n")),
  ).not.toContain(recoveryKey!);
});

test("long encrypted history can seek to the beginning without manual paging", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 480 });
  await signIn(page);

  const firstHistoricalPage = page.locator(
    '[data-message-id="demo-history-2023:!design:delima.local"]',
  );
  const oldestMessage = page.locator(
    '[data-message-id="demo-history-2021:!design:delima.local"]',
  );
  await expect(firstHistoricalPage).toHaveCount(0);
  await expect(oldestMessage).toHaveCount(0);

  await page.getByRole("button", { name: "Go to date" }).click();
  const goToDate = page.getByRole("dialog", { name: "Go to date" });
  await expect(goToDate.getByLabel("Date")).toBeFocused();
  await goToDate.getByRole("button", { name: "Beginning" }).click();

  await expect(
    page.getByRole("status").filter({ hasText: "Finding the beginning" }),
  ).toBeVisible();
  await expect(oldestMessage).toContainText(
    "Delima reached the beginning of the available secure history.",
  );
  await expect(firstHistoricalPage).toContainText(
    "This retained encrypted message is from the 2023 project archive.",
  );
  await expect(oldestMessage).toBeFocused();
});

test("archived conversations stay browseable and read-only", async ({ page }) => {
  await signIn(page);

  const archivedScope = page.getByRole("button", { name: /Archived/u });
  await archivedScope.click();
  await expect(archivedScope).toHaveAttribute("aria-pressed", "true");

  const archivedConversation = conversationOption(page, "Release retrospective");
  await expect(archivedConversation).toBeVisible();
  await archivedConversation.click();

  await expect(
    page.getByRole("heading", { name: "Release retrospective" }),
  ).toBeVisible();
  await expect(page.getByRole("note")).toContainText("This chat is archived");
  await expect(page.getByRole("note")).toContainText(
    "You can browse retained history, but you can’t send messages after leaving.",
  );
  await expect(composer(page, "Release retrospective")).toHaveCount(0);
  await expect(
    page.getByRole("log", { name: "Messages in Release retrospective" }),
  ).not.toBeEmpty();

  await page.getByRole("button", { name: "Recent", exact: true }).click();
  await expect(conversationOption(page, "Product design")).toBeVisible();
  await expect(archivedConversation).toHaveCount(0);
});

test("blocking hides a person across chats and locks their direct conversation", async ({
  page,
}) => {
  await signIn(page);

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Matrix account address" })
    .fill("@jordan:delima.local");
  await page.getByRole("button", { name: "Block", exact: true }).click();
  await expect(
    page.getByRole("list", { name: "Blocked Matrix accounts" }),
  ).toContainText("@jordan:delima.local");

  await page.getByRole("button", { name: "Chat", exact: true }).click();
  await conversationOption(page, "Jordan Lee").click();
  await expect(page.getByText("You blocked this person", { exact: true })).toBeVisible();
  await expect(page.getByText("That works for me — thank you.")).toHaveCount(0);
  await expect(composer(page, "Jordan Lee")).toHaveCount(0);

  await conversationOption(page, "Product design").click();
  await expect(
    page.locator('[data-message-id="$design-5"]').getByRole("button", {
      name: /🎉/u,
    }),
  ).toHaveCount(0);

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("button", { name: "Unblock @jordan:delima.local" })
    .click();
  await expect(
    page.getByRole("button", { name: "Unblock @jordan:delima.local" }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  await conversationOption(page, "Jordan Lee").click();
  await expect(composer(page, "Jordan Lee")).toBeEnabled();
});
