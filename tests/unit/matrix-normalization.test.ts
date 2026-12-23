import { describe, expect, it, vi } from "vitest";
import {
  normalizeMatrixEvent,
  normalizeMatrixRoom,
  rememberMatrixRoomAvatar,
  rememberMatrixRoomProfileAvatar,
} from "../../src/matrix";
import type {
  MatrixSdkClient,
  MatrixSdkEvent,
  MatrixSdkRoom,
} from "../../src/matrix/sdk-types";

function event(
  content: Record<string, unknown>,
  overrides: Partial<MatrixSdkEvent> = {},
): MatrixSdkEvent {
  return {
    status: null,
    getId: () => "$event",
    getTxnId: () => "txn",
    getSender: () => "@alice:example.test",
    getRoomId: () => "!room:example.test",
    getTs: () => 123,
    getType: () => "m.room.message",
    getWireType: () => "m.room.message",
    getContent: () => content,
    getOriginalContent: () => content,
    getUnsigned: () => ({}),
    isEncrypted: () => false,
    isDecryptionFailure: () => false,
    isRedacted: () => false,
    getClearContent: () => null,
    ...overrides,
  };
}

function room(events: MatrixSdkEvent[]): MatrixSdkRoom {
  return {
    roomId: "!room:example.test",
    name: "Secure project",
    getCanonicalAlias: () => null,
    getMembers: () => [
      { userId: "@me:example.test", name: "Me", membership: "join" },
      { userId: "@alice:example.test", name: "Alice", membership: "join" },
    ],
    getJoinedMemberCount: () => 2,
    getMember: (userId) =>
      userId === "@alice:example.test"
        ? { userId, name: "Alice", membership: "join" }
        : null,
    getMyMembership: () => "join",
    getUnreadNotificationCount: (type) => (type === "highlight" ? 2 : 5),
    getAvatarUrl: () => null,
    hasEncryptionStateEvent: () => true,
    getLiveTimeline: () => ({
      getEvents: () => events,
      getPaginationToken: () => null,
    }),
    findEventById: (eventId) =>
      events.find((candidate) => candidate.getId() === eventId),
    getAccountData: (type) =>
      type === "m.fully_read"
        ? event(
            { event_id: "$read-through" },
            { getType: () => "m.fully_read" },
          )
        : undefined,
  } as MatrixSdkRoom;
}

describe("Matrix normalization", () => {
  it("does not normalize a visible event from an ignored sender", () => {
    const blocked = event(
      { msgtype: "m.text", body: "Blocked private text" },
      { getSender: () => "@blocked:example.test" },
    );

    expect(
      normalizeMatrixEvent(
        blocked,
        room([blocked]),
        "https://example.test",
        false,
        new Set(["@blocked:example.test"]),
      ),
    ).toBeNull();
  });

  it("fails closed on unread badges while a lazy group roster is unverified", () => {
    const blockedUserId = "@blocked:example.test";
    const testRoom: MatrixSdkRoom = {
      ...room([]),
      getJoinedMemberCount: () => 20,
      getJoinedMembers: () => [],
      getMembers: () => [],
      getMember: () => null,
      membersLoaded: () => false,
      getUnreadNotificationCount: (type) => (type === "highlight" ? 2 : 5),
    };
    const client: MatrixSdkClient = {
      on: () => undefined,
      off: () => undefined,
      startClient: () => undefined,
      stopClient: () => undefined,
      getUserId: () => "@me:example.test",
      getRooms: () => [testRoom],
      getRoom: () => testRoom,
      getIgnoredUsers: () => [blockedUserId],
    };

    expect(
      normalizeMatrixRoom(
        testRoom,
        client,
        "https://example.test",
        "@me:example.test",
      ),
    ).toMatchObject({
      blockedMembershipUnknown: true,
      unreadCount: 0,
      mentionCount: 0,
    });
  });

  it("recognizes a blocked two-person counterpart from the avatar fallback", () => {
    const blockedUserId = "@blocked:example.test";
    const testRoom: MatrixSdkRoom = {
      ...room([]),
      getJoinedMemberCount: () => 2,
      getJoinedMembers: () => [],
      getMembers: () => [],
      getMember: () => null,
      getAvatarFallbackMember: () => ({
        userId: blockedUserId,
        name: "Blocked person",
        membership: "join",
      }),
      membersLoaded: () => false,
    };
    const client: MatrixSdkClient = {
      on: () => undefined,
      off: () => undefined,
      startClient: () => undefined,
      stopClient: () => undefined,
      getUserId: () => "@me:example.test",
      getRooms: () => [testRoom],
      getRoom: () => testRoom,
      getIgnoredUsers: () => [blockedUserId],
    };

    const conversation = normalizeMatrixRoom(
      testRoom,
      client,
      "https://example.test",
      "@me:example.test",
    );

    expect(conversation).toMatchObject({
      isDirect: true,
      directUserId: blockedUserId,
      blockedParticipantIds: [blockedUserId],
    });
    expect(conversation.blockedMembershipUnknown).not.toBe(true);
  });

  it("privacy-gates an unresolved two-person room until its roster hydrates", () => {
    const blockedUserId = "@blocked:example.test";
    const testRoom: MatrixSdkRoom = {
      ...room([]),
      getJoinedMemberCount: () => 2,
      getJoinedMembers: () => [],
      getMembers: () => [],
      getMember: () => null,
      getAvatarFallbackMember: () => undefined,
      membersLoaded: () => false,
    };
    const client: MatrixSdkClient = {
      on: () => undefined,
      off: () => undefined,
      startClient: () => undefined,
      stopClient: () => undefined,
      getUserId: () => "@me:example.test",
      getRooms: () => [testRoom],
      getRoom: () => testRoom,
      getIgnoredUsers: () => [blockedUserId],
    };

    expect(
      normalizeMatrixRoom(
        testRoom,
        client,
        "https://example.test",
        "@me:example.test",
      ),
    ).toMatchObject({
      participantCount: 2,
      blockedMembershipUnknown: true,
      unreadCount: 0,
      mentionCount: 0,
    });
  });

  it("uses the latest allowed message and derives privacy-safe room signals", () => {
    const BLOCKED = "@blocked:example.test";
    const ALLOWED = "@allowed:example.test";
    const allowed = event(
      { msgtype: "m.text", body: "Allowed latest visible text" },
      {
        getId: () => "$allowed",
        getSender: () => ALLOWED,
        getTs: () => 200,
      },
    );
    const blocked = event(
      { msgtype: "m.text", body: "Blocked newer private text" },
      {
        getId: () => "$blocked",
        getSender: () => BLOCKED,
        getTs: () => 300,
      },
    );
    const members = [
      { userId: "@me:example.test", name: "Me", membership: "join" },
      {
        userId: ALLOWED,
        name: "Allowed Person",
        membership: "join",
        user: { presence: "online", presenceStatusMsg: "Allowed status" },
      },
      {
        userId: BLOCKED,
        name: "Blocked Person",
        membership: "join",
        typing: true,
        user: { presence: "online", presenceStatusMsg: "Blocked status" },
      },
    ];
    const testRoom: MatrixSdkRoom = {
      ...room([allowed, blocked]),
      getJoinedMemberCount: () => 3,
      getJoinedMembers: () => members,
      getMember: (userId) => members.find((member) => member.userId === userId) ?? null,
      membersLoaded: () => true,
      getUnreadNotificationCount: (type) => (type === "highlight" ? 1 : 2),
      getRoomUnreadNotificationCount: (type) => (type === "highlight" ? 1 : 2),
      hasUserReadEvent: () => false,
    };
    const client: MatrixSdkClient = {
      on: () => undefined,
      off: () => undefined,
      startClient: () => undefined,
      stopClient: () => undefined,
      getUserId: () => "@me:example.test",
      getHomeserverUrl: () => "https://example.test",
      getRooms: () => [testRoom],
      getRoom: () => testRoom,
      getIgnoredUsers: () => [BLOCKED],
      getPushActionsForEvent: (candidate) => ({
        notify: true,
        tweaks: { highlight: candidate.getSender() === BLOCKED },
      }),
    };

    expect(
      normalizeMatrixRoom(
        testRoom,
        client,
        "https://example.test",
        "@me:example.test",
      ),
    ).toMatchObject({
      participantCount: 3,
      participantNames: ["Allowed Person"],
      participantPresence: [
        {
          userId: ALLOWED,
          name: "Allowed Person",
          state: "available",
          statusMessage: "Allowed status",
        },
      ],
      blockedParticipantIds: [BLOCKED],
      lastActivityAt: 200,
      lastMessageSenderId: ALLOWED,
      lastMessagePreview: "Allowed latest visible text",
      unreadCount: 1,
      mentionCount: 0,
    });
    expect(
      normalizeMatrixRoom(
        testRoom,
        client,
        "https://example.test",
        "@me:example.test",
      ),
    ).not.toHaveProperty("typingParticipants");
  });

  it("marks an ignored invitation and withholds a blocked DM avatar", () => {
    const BLOCKED = "@blocked:example.test";
    const avatar = "https://example.test/blocked.png";
    const blockedMember = {
      userId: BLOCKED,
      name: "Blocked Person",
      membership: "invite",
      getAvatarUrl: () => avatar,
    };
    const testRoom: MatrixSdkRoom = {
      ...room([]),
      name: "Blocked Person",
      getMyMembership: () => "invite",
      getJoinedMemberCount: () => 2,
      getJoinedMembers: () => [
        { userId: "@me:example.test", name: "Me", membership: "join" },
        blockedMember,
      ],
      getMembers: () => [
        { userId: "@me:example.test", name: "Me", membership: "join" },
        blockedMember,
      ],
      getMember: (userId) => userId === BLOCKED ? blockedMember : null,
      getAvatarFallbackMember: () => blockedMember,
      getDMInviter: () => BLOCKED,
    };
    const client: MatrixSdkClient = {
      on: () => undefined,
      off: () => undefined,
      startClient: () => undefined,
      stopClient: () => undefined,
      getUserId: () => "@me:example.test",
      getRooms: () => [testRoom],
      getRoom: () => testRoom,
      getIgnoredUsers: () => [BLOCKED],
      getAccountData: (type) =>
        type === "m.direct"
          ? event(
              { [BLOCKED]: [testRoom.roomId] },
              { getType: () => "m.direct" },
            )
          : undefined,
    };

    const normalized = normalizeMatrixRoom(
      testRoom,
      client,
      "https://example.test",
      "@me:example.test",
    );

    expect(normalized).toMatchObject({
      membership: "invited",
      blockedInvite: true,
      blockedParticipantIds: [BLOCKED],
    });
    expect(normalized).not.toHaveProperty("avatarUrl");
    expect(JSON.stringify(normalized)).not.toContain(avatar);
  });

  it("projects presence and typing only for a compact room roster", () => {
    const testRoom: MatrixSdkRoom = {
      ...room([]),
      getJoinedMembers: () => [
        { userId: "@me:example.test", name: "Me", membership: "join" },
        {
          userId: "@alice:example.test",
          name: "Alice",
          membership: "join",
          typing: true,
          user: {
            presence: "online",
            currentlyActive: true,
            presenceStatusMsg: "Reviewing designs",
          },
        },
      ],
    };
    const client: MatrixSdkClient = {
      on: () => undefined,
      off: () => undefined,
      startClient: () => undefined,
      stopClient: () => undefined,
      getUserId: () => "@me:example.test",
      getRooms: () => [testRoom],
      getRoom: () => testRoom,
    };

    expect(
      normalizeMatrixRoom(testRoom, client, "https://example.test", "@me:example.test"),
    ).toMatchObject({
      participantPresence: [{
        userId: "@alice:example.test",
        name: "Alice",
        state: "available",
        statusMessage: "Reviewing designs",
      }],
      typingParticipants: [{ userId: "@alice:example.test", state: "available" }],
    });
  });

  it("uses the other member's profile photo for a direct room without a room avatar", () => {
    const participantAvatar = "https://example.test/_matrix/media/v3/thumbnail/example.test/alice?width=40";
    const testRoom: MatrixSdkRoom = {
      ...room([]),
      getJoinedMembers: () => [
        { userId: "@me:example.test", name: "Me", membership: "join" },
        {
          userId: "@alice:example.test",
          name: "Alice",
          membership: "join",
          getAvatarUrl: vi.fn(() => participantAvatar),
        },
      ],
      getAvatarUrl: () => null,
    };
    const client: MatrixSdkClient = {
      on: () => undefined,
      off: () => undefined,
      startClient: () => undefined,
      stopClient: () => undefined,
      getUserId: () => "@me:example.test",
      getRooms: () => [testRoom],
      getRoom: () => testRoom,
    };

    expect(
      normalizeMatrixRoom(testRoom, client, "https://example.test", "@me:example.test"),
    ).toMatchObject({
      avatarUrl: participantAvatar,
      participantPresence: [{
        userId: "@alice:example.test",
        avatarUrl: participantAvatar,
      }],
    });
  });

  it("does not assign one member's photo to a group room without a room avatar", () => {
    const testRoom: MatrixSdkRoom = {
      ...room([]),
      getJoinedMemberCount: () => 3,
      getJoinedMembers: () => [
        { userId: "@me:example.test", name: "Me", membership: "join" },
        {
          userId: "@alice:example.test",
          name: "Alice",
          membership: "join",
          getAvatarUrl: () => "https://example.test/alice.png",
        },
        { userId: "@bob:example.test", name: "Bob", membership: "join" },
      ],
      getAvatarUrl: () => null,
    };
    const client: MatrixSdkClient = {
      on: () => undefined,
      off: () => undefined,
      startClient: () => undefined,
      stopClient: () => undefined,
      getUserId: () => "@me:example.test",
      getRooms: () => [testRoom],
      getRoom: () => testRoom,
    };

    expect(
      normalizeMatrixRoom(testRoom, client, "https://example.test", "@me:example.test"),
    ).not.toHaveProperty("avatarUrl");
  });

  it("prefers materialized Matrix media over truthy legacy member and room URLs", () => {
    const legacyMember = "https://example.test/legacy-member";
    const legacyRoom = "https://example.test/legacy-room";
    const message = event(
      { msgtype: "m.text", body: "Hello" },
      { getSender: () => "@alice:example.test" },
    );
    const alice = {
      userId: "@alice:example.test",
      name: "Alice",
      membership: "join" as const,
      getAvatarUrl: () => legacyMember,
    };
    const testRoom: MatrixSdkRoom = {
      ...room([message]),
      getJoinedMembers: () => [
        { userId: "@me:example.test", name: "Me", membership: "join" },
        alice,
      ],
      getMember: (userId) => (userId === alice.userId ? alice : null),
      getAvatarUrl: () => legacyRoom,
    };
    const client: MatrixSdkClient = {
      on: () => undefined,
      off: () => undefined,
      startClient: () => undefined,
      stopClient: () => undefined,
      getUserId: () => "@me:example.test",
      getRooms: () => [testRoom],
      getRoom: () => testRoom,
    };
    rememberMatrixRoomProfileAvatar(
      testRoom,
      alice.userId,
      "blob:resolved-member",
    );
    rememberMatrixRoomAvatar(testRoom, "blob:resolved-room");

    expect(
      normalizeMatrixRoom(
        testRoom,
        client,
        "https://example.test",
        "@me:example.test",
      ),
    ).toMatchObject({
      avatarUrl: "blob:resolved-room",
      participantPresence: [
        expect.objectContaining({ avatarUrl: "blob:resolved-member" }),
      ],
    });
    expect(
      normalizeMatrixEvent(
        message,
        testRoom,
        "https://example.test",
      ),
    ).toMatchObject({ senderAvatarUrl: "blob:resolved-member" });
  });

  it("normalizes plain and formatted messages without treating HTML as plain text", () => {
    const formatted = event({
      msgtype: "m.text",
      body: "Hello",
      format: "org.matrix.custom.html",
      formatted_body: "<strong>Hello</strong>",
    });

    expect(
      normalizeMatrixEvent(
        formatted,
        room([formatted]),
        "https://example.test",
      ),
    ).toMatchObject({
      eventId: "$event",
      transactionId: "txn",
      senderName: "Alice",
      kind: "text",
      body: "Hello",
      formattedBody: "<strong>Hello</strong>",
      deliveryState: "sent",
    });
  });

  it("removes a rich-reply fallback without duplicating the quoted message", () => {
    const reply = event({
      msgtype: "m.text",
      body: "> <@bob:example.test> Earlier message\n> second line\n\nActual reply",
      format: "org.matrix.custom.html",
      formatted_body:
        '<mx-reply><blockquote><a href="https://matrix.to/#/@bob:example.test">Bob</a><br>Earlier message</blockquote></mx-reply><p>Actual <strong>reply</strong></p>',
      "m.relates_to": {
        "m.in_reply_to": { event_id: "$earlier" },
      },
    });

    expect(
      normalizeMatrixEvent(reply, room([reply]), "https://example.test"),
    ).toMatchObject({
      body: "Actual reply",
      formattedBody: "<p>Actual <strong>reply</strong></p>",
    });
  });

  it("leaves absent and malformed rich-reply wrappers intact", () => {
    const malformedBody =
      "<mx-reply><blockquote>Unclosed compatibility quote</blockquote><p>Actual reply</p>";
    const malformed = event({
      msgtype: "m.text",
      body: "Actual reply",
      format: "org.matrix.custom.html",
      formatted_body: malformedBody,
    });

    expect(
      normalizeMatrixEvent(malformed, room([malformed]), "https://example.test"),
    ).toMatchObject({ formattedBody: malformedBody });
  });

  it("distinguishes decrypted, pending, failed, and redacted messages", () => {
    const decrypted = event(
      { msgtype: "m.text", body: "Decrypted" },
      {
        getWireType: () => "m.room.encrypted",
        isEncrypted: () => true,
        getClearContent: () => ({ msgtype: "m.text", body: "Decrypted" }),
      },
    );
    const pending = event({}, {
      getType: () => "m.room.encrypted",
      getWireType: () => "m.room.encrypted",
      isEncrypted: () => true,
      getClearContent: () => null,
    });
    const failed = event({}, {
      getType: () => "m.room.message",
      getWireType: () => "m.room.encrypted",
      isEncrypted: () => true,
      isDecryptionFailure: () => true,
      getClearContent: () => ({ msgtype: "m.bad.encrypted" }),
    });
    const redacted = event({}, { isRedacted: () => true });
    const testRoom = room([decrypted, pending, failed, redacted]);

    expect(
      normalizeMatrixEvent(decrypted, testRoom, "https://example.test"),
    ).toMatchObject({ kind: "text", body: "Decrypted" });
    expect(
      normalizeMatrixEvent(pending, testRoom, "https://example.test"),
    ).toMatchObject({ kind: "encrypted", body: "Decrypting message…" });
    expect(
      normalizeMatrixEvent(failed, testRoom, "https://example.test"),
    ).toMatchObject({
      kind: "encrypted",
      body: "Could not load this message securely.",
    });
    expect(
      normalizeMatrixEvent(redacted, testRoom, "https://example.test"),
    ).toMatchObject({ kind: "redacted", body: "Message removed" });
  });

  it("detects encrypted and muted rooms from authoritative SDK state", () => {
    const latest = event({ msgtype: "m.text", body: "Latest" });
    const testRoom = room([latest]);
    const client: MatrixSdkClient = {
      on: () => undefined,
      off: () => undefined,
      startClient: () => undefined,
      stopClient: () => undefined,
      getUserId: () => "@me:example.test",
      getRooms: () => [testRoom],
      getRoom: () => testRoom,
      getRoomPushRule: () => ({
        enabled: true,
        actions: ["dont_notify"],
      }),
    };

    expect(
      normalizeMatrixRoom(
        testRoom,
        client,
        "https://example.test",
        "@me:example.test",
      ),
    ).toMatchObject({
      id: "!room:example.test",
      participantNames: ["Alice"],
      isEncrypted: true,
      isMuted: true,
      readMarkerEventId: "$read-through",
      unreadCount: 5,
      mentionCount: 2,
      lastMessagePreview: "Latest",
    });
  });

  it("keeps the joined-member count authoritative while a small roster hydrates", () => {
    let membersComplete = false;
    const partialMembers = [
      { userId: "@me:example.test", name: "Me", membership: "join" },
      { userId: "@alice:example.test", name: "Alice", membership: "join" },
      { userId: "@bob:example.test", name: "Bob", membership: "join" },
    ];
    const allMembers = [
      ...partialMembers,
      { userId: "@carol:example.test", name: "Carol", membership: "join" },
      { userId: "@dana:example.test", name: "Dana", membership: "join" },
      { userId: "@evan:example.test", name: "Evan", membership: "join" },
    ];
    const testRoom: MatrixSdkRoom = {
      ...room([]),
      getJoinedMemberCount: () => 6,
      getJoinedMembers: () =>
        membersComplete ? allMembers : partialMembers,
      membersLoaded: () => membersComplete,
    };
    const client: MatrixSdkClient = {
      on: () => undefined,
      off: () => undefined,
      startClient: () => undefined,
      stopClient: () => undefined,
      getUserId: () => "@me:example.test",
      getRooms: () => [testRoom],
      getRoom: () => testRoom,
    };

    expect(
      normalizeMatrixRoom(
        testRoom,
        client,
        "https://example.test",
        "@me:example.test",
      ),
    ).toMatchObject({
      participantCount: 6,
      participantNames: ["Alice", "Bob"],
      membersComplete: false,
    });

    membersComplete = true;

    expect(
      normalizeMatrixRoom(
        testRoom,
        client,
        "https://example.test",
        "@me:example.test",
      ),
    ).toMatchObject({
      participantCount: 6,
      participantNames: ["Alice", "Bob", "Carol", "Dana", "Evan"],
      membersComplete: true,
    });
  });

  it("does not request or retain member names for rooms over the small-room limit", () => {
    const getJoinedMembers = vi.fn(() =>
      Array.from({ length: 25 }, (_, index) => ({
        userId: `@member-${index}:example.test`,
        name: `Member ${index}`,
        membership: "join",
      })),
    );
    const testRoom: MatrixSdkRoom = {
      ...room([]),
      getJoinedMemberCount: () => 25,
      getJoinedMembers,
      membersLoaded: () => true,
    };
    const client: MatrixSdkClient = {
      on: () => undefined,
      off: () => undefined,
      startClient: () => undefined,
      stopClient: () => undefined,
      getUserId: () => "@me:example.test",
      getRooms: () => [testRoom],
      getRoom: () => testRoom,
    };

    expect(
      normalizeMatrixRoom(
        testRoom,
        client,
        "https://example.test",
        "@me:example.test",
      ),
    ).toMatchObject({
      participantCount: 25,
      participantNames: [],
      membersComplete: false,
    });
    expect(getJoinedMembers).not.toHaveBeenCalled();
  });

  it("uses current joined-member semantics for a fully known archived room", () => {
    const archivedMembers = [
      { userId: "@alice:example.test", name: "Alice", membership: "join" },
      { userId: "@bob:example.test", name: "Bob", membership: "join" },
      { userId: "@carol:example.test", name: "Carol", membership: "join" },
    ];
    const testRoom: MatrixSdkRoom = {
      ...room([]),
      getMyMembership: () => "leave",
      getJoinedMemberCount: () => 3,
      getJoinedMembers: () => archivedMembers,
      membersLoaded: () => true,
    };
    const client: MatrixSdkClient = {
      on: () => undefined,
      off: () => undefined,
      startClient: () => undefined,
      stopClient: () => undefined,
      getUserId: () => "@me:example.test",
      getRooms: () => [testRoom],
      getRoom: () => testRoom,
    };

    expect(
      normalizeMatrixRoom(
        testRoom,
        client,
        "https://example.test",
        "@me:example.test",
      ),
    ).toMatchObject({
      membership: "left",
      participantCount: 3,
      participantNames: ["Alice", "Bob", "Carol"],
      membersComplete: true,
    });
  });

  it("uses the SDK's real public/private receipt position to clear stale counts", () => {
    const older = event(
      { msgtype: "m.text", body: "Older" },
      { getId: () => "$older", getTs: () => 100 },
    );
    const latest = event(
      { msgtype: "m.text", body: "Latest" },
      { getId: () => "$latest", getTs: () => 200 },
    );
    const receiptQueries: Array<readonly [string, boolean | undefined]> = [];
    const testRoom: MatrixSdkRoom = {
      ...room([older, latest]),
      getRoomUnreadNotificationCount: (type) =>
        type === "highlight" ? 2 : 5,
      getAccountData: (type) =>
        type === "m.fully_read"
          ? event(
              { event_id: "$older" },
              { getType: () => "m.fully_read" },
            )
          : undefined,
      getEventReadUpTo: (userId, ignoreSynthesized) => {
        receiptQueries.push([userId, ignoreSynthesized]);
        return "$latest";
      },
    };
    const client: MatrixSdkClient = {
      on: () => undefined,
      off: () => undefined,
      startClient: () => undefined,
      stopClient: () => undefined,
      getUserId: () => "@me:example.test",
      getRooms: () => [testRoom],
      getRoom: () => testRoom,
    };

    expect(
      normalizeMatrixRoom(
        testRoom,
        client,
        "https://example.test",
        "@me:example.test",
      ),
    ).toMatchObject({
      readMarkerEventId: "$latest",
      unreadCount: 0,
      mentionCount: 0,
      lastMessagePreview: "Latest",
    });
    expect(receiptQueries).toEqual([["@me:example.test", true]]);
  });

  it("clears only main-timeline counts when unread threads remain", () => {
    const latest = event(
      { msgtype: "m.text", body: "Latest" },
      { getId: () => "$latest", getTs: () => 200 },
    );
    const testRoom: MatrixSdkRoom = {
      ...room([latest]),
      getUnreadNotificationCount: (type) =>
        type === "highlight" ? 3 : 7,
      getRoomUnreadNotificationCount: (type) =>
        type === "highlight" ? 2 : 5,
      getEventReadUpTo: () => "$latest",
      hasUserReadEvent: () => true,
    };
    const client: MatrixSdkClient = {
      on: () => undefined,
      off: () => undefined,
      startClient: () => undefined,
      stopClient: () => undefined,
      getUserId: () => "@me:example.test",
      getRooms: () => [testRoom],
      getRoom: () => testRoom,
    };

    expect(
      normalizeMatrixRoom(
        testRoom,
        client,
        "https://example.test",
        "@me:example.test",
      ),
    ).toMatchObject({
      unreadCount: 2,
      mentionCount: 1,
    });
  });

  it("does not clear room counts from a thread-scoped latest receipt", () => {
    const latestThreadReply = event(
      { msgtype: "m.text", body: "Thread reply" },
      {
        getId: () => "$thread-reply",
        getTs: () => 200,
        threadRootId: "$thread-root",
        isThreadRoot: false,
      },
    );
    const testRoom: MatrixSdkRoom = {
      ...room([latestThreadReply]),
      getRoomUnreadNotificationCount: (type) =>
        type === "highlight" ? 2 : 5,
      getEventReadUpTo: () => "$thread-reply",
      hasUserReadEvent: () => true,
    };
    const client: MatrixSdkClient = {
      on: () => undefined,
      off: () => undefined,
      startClient: () => undefined,
      stopClient: () => undefined,
      getUserId: () => "@me:example.test",
      getRooms: () => [testRoom],
      getRoom: () => testRoom,
    };

    expect(
      normalizeMatrixRoom(
        testRoom,
        client,
        "https://example.test",
        "@me:example.test",
      ),
    ).toMatchObject({
      unreadCount: 5,
      mentionCount: 2,
    });
  });

  it("distinguishes pre-encryption media from a clear-media downgrade", () => {
    const beforeEncryption = event(
      {
        msgtype: "m.file",
        body: "legacy.txt",
        url: "mxc://example.test/legacy",
        info: { mimetype: "text/plain", size: 6 },
      },
      { getId: () => "$legacy", getTs: () => 100 },
    );
    const encrypted = event(
      { msgtype: "m.text", body: "Secure" },
      {
        getId: () => "$secure",
        getTs: () => 200,
        getWireType: () => "m.room.encrypted",
        isEncrypted: () => true,
        getClearContent: () => ({ msgtype: "m.text", body: "Secure" }),
      },
    );
    const encryptionTransition = event(
      { algorithm: "m.megolm.v1.aes-sha2" },
      {
        getId: () => "$encryption-transition",
        getTs: () => 200,
        getType: () => "m.room.encryption",
        getWireType: () => "m.room.encryption",
      },
    );
    const afterEncryption = event(
      {
        msgtype: "m.file",
        body: "downgrade.txt",
        url: "mxc://example.test/downgrade",
        info: { mimetype: "text/plain", size: 9 },
      },
      { getId: () => "$downgrade", getTs: () => 300 },
    );
    const testRoom = room([
      beforeEncryption,
      encryptionTransition,
      encrypted,
      afterEncryption,
    ]);

    expect(
      normalizeMatrixEvent(beforeEncryption, testRoom, "https://example.test"),
    ).toMatchObject({
      attachment: { encryptionProvenance: "pre-encryption-event" },
    });
    expect(
      normalizeMatrixEvent(afterEncryption, testRoom, "https://example.test"),
    ).toMatchObject({
      attachment: { encryptionProvenance: "unexpected-clear-event" },
    });

    const incompleteTimeline = {
      ...testRoom,
      getLiveTimeline: () => ({
        getEvents: () => [beforeEncryption, encrypted, afterEncryption],
        getPaginationToken: () => "more-history",
      }),
    } as MatrixSdkRoom;
    expect(
      normalizeMatrixEvent(
        beforeEncryption,
        incompleteTimeline,
        "https://example.test",
      ),
    ).toMatchObject({
      attachment: { encryptionProvenance: "unexpected-clear-event" },
    });
  });
});

describe("membership activity", () => {
  function membership(next: string, previous: string | undefined, actor = "@alice:example.test", target = "@bob:example.test") {
    return event({ membership: next }, {
      getType: () => "m.room.member",
      getStateKey: () => target,
      getSender: () => actor,
      getUnsigned: () => previous ? { prev_content: { membership: previous } } : {},
    });
  }
  it.each([
    ["join", "invite", "@bob:example.test", "@bob:example.test joined the chat"],
    ["leave", "join", "@bob:example.test", "@bob:example.test left the chat"],
    ["leave", "join", "@alice:example.test", "Alice removed @bob:example.test from the chat"],
    ["invite", "leave", "@alice:example.test", "Alice invited @bob:example.test to the chat"],
    ["ban", "join", "@alice:example.test", "Alice banned @bob:example.test from the chat"],
    ["leave", "ban", "@alice:example.test", "Alice unbanned @bob:example.test"],
  ])("describes %s after %s", (next, previous, actor, body) => {
    const change = membership(next, previous, actor);
    expect(normalizeMatrixEvent(change, room([change]), "")).toMatchObject({ kind: "membership", body });
  });
  it("omits profile changes, unrelated state, redacted membership, and blocked participants", () => {
    const profile = membership("join", "join");
    const otherState = event({}, { getType: () => "m.room.topic", isRedacted: () => true });
    const redacted = { ...membership("join", "invite"), isRedacted: () => true };
    const blocked = membership("join", "invite");
    for (const change of [profile, otherState, redacted]) expect(normalizeMatrixEvent(change, room([change]), "")).toBeNull();
    expect(normalizeMatrixEvent(blocked, room([blocked]), "", false, new Set(["@bob:example.test"]))).toBeNull();
  });
});
