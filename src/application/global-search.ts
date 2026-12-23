import { searchTextScore } from "@/src/domain/global-search";
import type {
  Conversation,
  TimelineMessage,
} from "@/src/domain/models";
import type { MatrixSearchRecord } from "@/src/services/matrix-service";
import type {
  SearchDocument,
  SearchHit,
} from "@/src/search";
import type {
  ConversationListItemViewModel,
  GlobalSearchResultViewModel,
} from "@/src/ui/types";

const HTTP_URL_PATTERN = /https?:\/\/[^\s<>()\[\]{}"']+/iu;

export interface GlobalSearchCursor {
  readonly localOffset?: number;
  readonly localExhausted?: boolean;
  readonly serverToken?: string;
  readonly serverExhausted?: boolean;
  readonly publicRoomToken?: string;
  readonly publicRoomExhausted?: boolean;
}

export interface KnownSearchPerson {
  readonly userId: string;
  readonly displayName: string;
  readonly avatarUrl?: string;
  readonly conversationId?: string;
  readonly conversationName?: string;
}

function firstHttpUrl(value: string): string | undefined {
  const candidate = HTTP_URL_PATTERN.exec(value)?.[0]
    ?.replace(/[.,!?;:]+$/u, "")
    .slice(0, 2_048);
  if (!candidate) return undefined;
  try {
    const url = new URL(candidate);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

export function timelineMessagesToSearchDocuments(
  conversation: Pick<Conversation, "id" | "name" | "isEncrypted">,
  messages: readonly TimelineMessage[],
): SearchDocument[] {
  return messages.flatMap((message) => {
    if (
      !message.eventId ||
      message.deliveryState !== "sent" ||
      ["encrypted", "redacted", "membership", "unsupported"].includes(message.kind)
    ) {
      return [];
    }
    const attachment = message.attachment;
    const body = (message.body ?? attachment?.name ?? "").trim();
    if (!body && !attachment) return [];
    const url = attachment ? undefined : firstHttpUrl(body);
    return [
      {
        id: message.eventId,
        roomId: conversation.id,
        eventId: message.eventId,
        senderId: message.senderId,
        senderName: message.senderName || message.senderId,
        roomName: conversation.name || conversation.id,
        body,
        timestamp: message.timestamp,
        kind: attachment ? "file" : url ? "link" : "message",
        ...(attachment ? { attachmentName: attachment.name } : {}),
        ...(attachment ? { mimeType: attachment.mimeType } : {}),
        ...(url ? { url } : {}),
        encrypted: conversation.isEncrypted,
      } satisfies SearchDocument,
    ];
  });
}

export function matrixRecordToSearchDocument(
  record: MatrixSearchRecord,
  roomName: string,
): SearchDocument {
  return {
    id: record.eventId,
    roomId: record.roomId,
    eventId: record.eventId,
    senderId: record.senderId,
    senderName: record.senderName || record.senderId,
    roomName: roomName || record.roomId,
    body: record.body,
    timestamp: record.timestamp,
    kind: record.kind,
    ...(record.attachmentName
      ? { attachmentName: record.attachmentName }
      : {}),
    ...(record.attachmentMimeType
      ? { mimeType: record.attachmentMimeType }
      : {}),
    ...(record.linkUrl ? { url: record.linkUrl } : {}),
    encrypted: record.encrypted,
  };
}

export function searchHitToViewModel(
  hit: SearchHit,
  conversation: Pick<Conversation, "name" | "avatarUrl"> | undefined,
): GlobalSearchResultViewModel {
  const document = hit.document;
  const isFile = document.kind === "file";
  return {
    id: `${isFile ? "file" : "message"}:${document.roomId}:${document.id}`,
    kind: isFile ? "file" : "message",
    title: isFile
      ? document.attachmentName || document.body || "Attachment"
      : document.senderName,
    subtitle: isFile
      ? `${document.senderName} · ${conversation?.name ?? document.roomName}`
      : conversation?.name ?? document.roomName,
    snippet: hit.snippet.text || document.body,
    ...(conversation?.avatarUrl ? { avatarUrl: conversation.avatarUrl } : {}),
    conversationId: document.roomId,
    conversationName: conversation?.name ?? document.roomName,
    messageId: document.eventId ?? document.id,
    userId: document.senderId,
    timestamp: document.timestamp,
    ...(document.mimeType ? { mimeType: document.mimeType } : {}),
  };
}

export function matrixRecordToViewModel(
  record: MatrixSearchRecord,
  conversation: Pick<Conversation, "name" | "avatarUrl"> | undefined,
): GlobalSearchResultViewModel {
  const isFile = record.kind === "file";
  const roomName = conversation?.name ?? record.roomId;
  return {
    id: `${isFile ? "file" : "message"}:${record.roomId}:${record.eventId}`,
    kind: isFile ? "file" : "message",
    title: isFile
      ? record.attachmentName || record.body || "Attachment"
      : record.senderName,
    subtitle: isFile
      ? `${record.senderName} · ${roomName}`
      : roomName,
    snippet: record.body,
    ...(record.senderAvatarUrl
      ? { avatarUrl: record.senderAvatarUrl }
      : conversation?.avatarUrl
        ? { avatarUrl: conversation.avatarUrl }
        : {}),
    conversationId: record.roomId,
    conversationName: roomName,
    messageId: record.eventId,
    userId: record.senderId,
    timestamp: record.timestamp,
    ...(record.attachmentMimeType
      ? { mimeType: record.attachmentMimeType }
      : {}),
  };
}

export function conversationSearchResults(
  conversations: readonly ConversationListItemViewModel[],
  query: string,
  limit: number,
): GlobalSearchResultViewModel[] {
  return conversations
    .map((conversation) => {
      const score = Math.max(
        searchTextScore(conversation.name, query, 1_000),
        searchTextScore(conversation.participantNames?.join(" "), query, 760),
        searchTextScore(conversation.preview, query, 320),
      );
      return { conversation, score };
    })
    .filter(({ score }) => score > 0)
    .sort(
      (left, right) =>
        right.score - left.score ||
        (right.conversation.updatedAt ?? 0) -
          (left.conversation.updatedAt ?? 0),
    )
    .slice(0, limit)
    .map(({ conversation }) => ({
      id: `conversation:${conversation.id}`,
      kind: "conversation" as const,
      title: conversation.name,
      subtitle:
        conversation.preview ??
        conversation.participantNames?.slice(0, 3).join(", "),
      ...(conversation.avatarUrl ? { avatarUrl: conversation.avatarUrl } : {}),
      conversationId: conversation.id,
      conversationName: conversation.name,
      ...(conversation.updatedAt ? { timestamp: conversation.updatedAt } : {}),
    }));
}

export function peopleSearchResults(
  people: readonly KnownSearchPerson[],
  query: string,
  limit: number,
): GlobalSearchResultViewModel[] {
  return people
    .map((person) => ({
      person,
      score: Math.max(
        searchTextScore(person.displayName, query, 1_000),
        searchTextScore(person.userId, query, 860),
      ),
    }))
    .filter(({ score }) => score > 0)
    .sort(
      (left, right) =>
        right.score - left.score ||
        left.person.displayName.localeCompare(right.person.displayName),
    )
    .slice(0, limit)
    .map(({ person }) => ({
      id: `person:${person.userId}`,
      kind: "person" as const,
      title: person.displayName || person.userId,
      subtitle: person.userId,
      ...(person.avatarUrl ? { avatarUrl: person.avatarUrl } : {}),
      ...(person.conversationId
        ? { conversationId: person.conversationId }
        : {}),
      ...(person.conversationName
        ? { conversationName: person.conversationName }
        : {}),
      userId: person.userId,
    }));
}

export function mergeUniqueSearchResults(
  ...groups: readonly (readonly GlobalSearchResultViewModel[])[]
): GlobalSearchResultViewModel[] {
  const merged: GlobalSearchResultViewModel[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const result of group) {
      const identity =
        result.kind === "person"
          ? `person:${result.userId ?? result.id}`
          : result.kind === "conversation"
            ? `conversation:${result.conversationId ?? result.id}`
            : `${result.kind}:${result.conversationId ?? ""}:${result.messageId ?? result.id}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      merged.push(result);
    }
  }
  return merged;
}

export function encodeGlobalSearchCursor(
  cursor: GlobalSearchCursor,
): string {
  return `delima-search-v1:${encodeURIComponent(JSON.stringify(cursor))}`;
}

export function decodeGlobalSearchCursor(
  value: string | undefined,
): GlobalSearchCursor {
  if (!value?.startsWith("delima-search-v1:")) return {};
  try {
    const parsed = JSON.parse(
      decodeURIComponent(value.slice("delima-search-v1:".length)),
    ) as Record<string, unknown>;
    return {
      ...(typeof parsed.localOffset === "number" &&
      Number.isFinite(parsed.localOffset) &&
      parsed.localOffset >= 0
        ? { localOffset: Math.floor(parsed.localOffset) }
        : {}),
      ...(parsed.localExhausted === true ? { localExhausted: true } : {}),
      ...(typeof parsed.serverToken === "string"
        ? { serverToken: parsed.serverToken }
        : {}),
      ...(parsed.serverExhausted === true ? { serverExhausted: true } : {}),
      ...(typeof parsed.publicRoomToken === "string"
        ? { publicRoomToken: parsed.publicRoomToken }
        : {}),
      ...(parsed.publicRoomExhausted === true
        ? { publicRoomExhausted: true }
        : {}),
    };
  } catch {
    return {};
  }
}
