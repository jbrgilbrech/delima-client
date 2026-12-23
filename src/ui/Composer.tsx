"use client";

import { KeyboardEvent, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, File, Image as ImageIcon, LoaderCircle, Mic, Paperclip, Reply, Send, Smile, Square, Type, WifiOff, X } from "lucide-react";
import { formatFileSize, isSafeInlineImage, validateAttachment } from "@/src/domain/media";
import { renderFormattedDraft } from "@/src/domain/formatted-draft";
import type { ConnectionState, ConversationViewModel, DelimaActions, MessageViewModel } from "./types";
import { Avatar } from "./Avatar";
import { EmojiPicker } from "./EmojiPicker";
import { GifPicker } from "./GifPicker";
import { useMentions } from "./useMentions";
import { useEmojiSuggestions } from "./useEmojiSuggestions";
import { useExperimental } from "./experimental";
import styles from "./DelimaApp.module.css";

interface ComposerProps {
  conversation: ConversationViewModel;
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
  currentUserId?: string;
  blockedUserIds?: readonly string[];
  onLoadMentionCandidates?: DelimaActions["onLoadMentionCandidates"];
  connectionState: ConnectionState;
  isSecondaryTab?: boolean;
  replyTo?: MessageViewModel;
  onCancelReply?(): void;
  onDraftChange(value: string): void;
  onTypingChange?(isTyping: boolean): void;
  onSend(body: string, replyToMessageId?: string): void | Promise<void>;
  onSendFormatted?(body: string, html: string): void | Promise<void>;
  onSendAttachment?(
    file: File,
    caption: string,
    options: { signal: AbortSignal; voiceDurationMs?: number; onProgress(loaded: number, total: number): void },
  ): Promise<void>;
}

export function Composer({
  conversation,
  inputRef,
  currentUserId = "",
  blockedUserIds,
  onLoadMentionCandidates,
  connectionState,
  isSecondaryTab,
  replyTo,
  onCancelReply,
  onDraftChange,
  onTypingChange,
  onSend,
  onSendFormatted,
  onSendAttachment,
}: ComposerProps) {
  const gifsEnabled = useExperimental("gifs");
  const listId = useId();
  const mentions = useMentions(conversation, currentUserId, blockedUserIds, onLoadMentionCandidates);
  const showingMentions = mentions.options.length > 0;
  const emojiSuggestions = useEmojiSuggestions();
  const showingEmoji = emojiSuggestions.options.length > 0;
  const hintId = useId();
  const errorId = useId();
  const internalTextareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = inputRef ?? internalTextareaRef;
  const sendButtonRef = useRef<HTMLButtonElement>(null);
  const recordButtonRef = useRef<HTMLButtonElement>(null);
  const manuallyStopped = useRef(false);
  const sendLock = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadAbortRef = useRef<AbortController | undefined>(undefined);
  const typingChangeRef = useRef(onTypingChange);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const [selectedFile, setSelectedFile] = useState<File>();
  const [uploadProgress, setUploadProgress] = useState<number>();
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [gifOpen, setGifOpen] = useState(false);
  const [formatting, setFormatting] = useState(false);
  const [recording, setRecording] = useState(false);
  const [voiceDurationMs, setVoiceDuration] = useState<number>();
  const recorder = useRef<MediaRecorder | undefined>(undefined);
  const recordTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(false);
  const nextCaret = useRef<number | undefined>(undefined);
  const draft = conversation.draft ?? "";
  const latestDraftRef = useRef(draft);

  useLayoutEffect(() => {
    latestDraftRef.current = draft;
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "0px";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 152)}px`;
    if (nextCaret.current !== undefined) {
      textarea.setSelectionRange(nextCaret.current, nextCaret.current);
      nextCaret.current = undefined;
    }
  }, [draft, textareaRef]);

  useEffect(() => {
    typingChangeRef.current = onTypingChange;
  }, [onTypingChange]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      uploadAbortRef.current?.abort();
      typingChangeRef.current?.(false);
      if (recorder.current?.state === "recording") recorder.current.stop();
      recorder.current?.stream.getTracks().forEach((track) => track.stop());
      clearTimeout(recordTimer.current);
    };
  }, []);

  const previewUrl = useMemo(
    () => selectedFile && isSafeInlineImage(selectedFile.type) ? URL.createObjectURL(selectedFile) : undefined,
    [selectedFile],
  );
  useEffect(() => () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  function updateDraft(value: string) {
    setError(undefined);
    onDraftChange(value);
    onTypingChange?.(value.trim().length > 0);
  }

  function insertMention(userId: string) {
    const { token } = mentions;
    if (!token) return;
    const suffix = draft.slice(token.end);
    const spacer = !suffix || !/^[\s.,!?;:)}\]]/u.test(suffix) ? " " : "";
    const prefix = draft.slice(0, token.start) + userId + spacer;
    nextCaret.current = prefix.length + (suffix.startsWith(" ") ? 1 : 0);
    mentions.close();
    updateDraft(prefix + suffix);
    textareaRef.current?.focus();
  }

  function insertSuggestedEmoji(emoji: string) {
    const token = emojiSuggestions.token;
    if (!token) return;
    const prefix = draft.slice(0, token.start) + emoji;
    nextCaret.current = prefix.length;
    emojiSuggestions.close();
    updateDraft(prefix + draft.slice(token.end));
    textareaRef.current?.focus();
  }

  function insertEmoji(emoji: string) {
    const textarea = textareaRef.current;
    const start = textarea?.selectionStart ?? draft.length;
    const end = textarea?.selectionEnd ?? start;
    const value = draft.slice(0, start) + emoji + draft.slice(end);
    if (value !== draft) nextCaret.current = start + emoji.length;
    updateDraft(value);
    setEmojiOpen(false);
  }

  function insertGif(link: string) {
    updateDraft(draft.trim() ? `${draft.trimEnd()}\n${link}` : link);
    setGifOpen(false);
  }

  function openFilePicker(accept: string) {
    if (!fileInputRef.current) return;
    fileInputRef.current.accept = accept;
    fileInputRef.current.click();
  }

  async function send() {
    const body = draft.trim();
    const draftAtSend = draft;
    if ((!body && !selectedFile) || sendLock.current || recording) return;
    mentions.close();
    emojiSuggestions.close();
    sendLock.current = true;
    setSending(true);
    setError(undefined);
    try {
      if (selectedFile && onSendAttachment) {
        const controller = new AbortController();
        uploadAbortRef.current = controller;
        setUploadProgress(0);
        await onSendAttachment(selectedFile, body, {
          signal: controller.signal,
          voiceDurationMs,
          onProgress: (loaded, total) => setUploadProgress(total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : undefined),
        });
        setSelectedFile(undefined);
        setVoiceDuration(undefined);
        setUploadProgress(undefined);
      } else if (formatting && onSendFormatted && !replyTo) {
        const formatted = renderFormattedDraft(body);
        if (!formatted.body.trim()) return;
        await onSendFormatted(formatted.body, formatted.html);
      } else {
        await onSend(body, replyTo?.id);
      }
      if (latestDraftRef.current === draftAtSend) onDraftChange("");
      onTypingChange?.(false);
      onCancelReply?.();
    } catch {
      if (!uploadAbortRef.current?.signal.aborted) {
        setError(selectedFile ? "The attachment wasn’t sent. It is still selected so you can try again." : "Your message wasn’t queued. Check your connection and try again.");
      }
    } finally {
      uploadAbortRef.current = undefined;
      sendLock.current = false;
      setSending(false);
      if (document.activeElement === textareaRef.current || document.activeElement === sendButtonRef.current) {
        textareaRef.current?.focus();
      }
    }
  }

  function chooseFile(file: File | undefined) {
    if (!file) return;
    const validation = validateAttachment(file);
    if (!validation.ok) {
      setError(validation.message);
      setSelectedFile(undefined);
      return;
    }
    setError(undefined);
    onCancelReply?.();
    setVoiceDuration(undefined);
    setSelectedFile(file);
    setUploadProgress(undefined);
  }

  function removeFile() {
    if (sending) uploadAbortRef.current?.abort();
    setSelectedFile(undefined);
    setVoiceDuration(undefined);
    setUploadProgress(undefined);
    setError(undefined);
  }

  function wrapSelection(startMarker: string, endMarker = startMarker) {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    nextCaret.current = end === start ? start + startMarker.length : end + startMarker.length + endMarker.length;
    updateDraft(draft.slice(0, start) + startMarker + draft.slice(start, end) + endMarker + draft.slice(end));
    textarea.focus();
  }

  async function recordVoice() {
    if (recorder.current?.state === "recording") {
      manuallyStopped.current = true;
      recorder.current.stop();
      return;
    }
    if (recording) return;
    manuallyStopped.current = false;
    setRecording(true);
    setError(undefined);
    let stream: MediaStream | undefined;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mounted.current) { stream.getTracks().forEach((track) => track.stop()); return; }
      const mimeType = ["audio/ogg;codecs=opus", "audio/webm;codecs=opus", "audio/mp4"].find((type) => MediaRecorder.isTypeSupported(type));
      if (!mimeType) throw new Error("This browser cannot record a supported audio format.");
      const source = new MediaRecorder(stream, { mimeType });
      const started = performance.now();
      const chunks: Blob[] = [];
      recorder.current = source;
      source.addEventListener("dataavailable", ({ data }) => { if (data.size) chunks.push(data); });
      source.addEventListener("error", () => {
        if (mounted.current) setError("The browser could not finish the recording.");
      });
      source.addEventListener("stop", () => {
        clearTimeout(recordTimer.current);
        source.stream.getTracks().forEach((track) => track.stop());
        recorder.current = undefined;
        if (!mounted.current) return;
        setRecording(false);
        const returnFocus = manuallyStopped.current && (document.activeElement === recordButtonRef.current || document.activeElement === document.body);
        manuallyStopped.current = false;
        if (returnFocus) textareaRef.current?.focus();
        if (!chunks.length) return;
        const type = source.mimeType.split(";")[0];
        const extension = type === "audio/mp4" ? "m4a" : type.split("/")[1];
        const file = new globalThis.File(chunks, `Voice message.${extension}`, { type });
        chooseFile(file);
        setVoiceDuration(Math.round(performance.now() - started));
      });
      source.start(250);
      recordTimer.current = setTimeout(() => { if (source.state === "recording") source.stop(); }, 120_000);
    } catch {
      stream?.getTracks().forEach((track) => track.stop());
      recorder.current = undefined;
      if (mounted.current) { setRecording(false); setError("Couldn’t record audio. Check microphone access and browser support."); }
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if (showingEmoji && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault(); emojiSuggestions.move(event.key === "ArrowDown" ? 1 : -1); return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault(); insertSuggestedEmoji(emojiSuggestions.options[emojiSuggestions.index].unicode); return;
      }
      if (event.key === "Escape") { event.preventDefault(); emojiSuggestions.close(); return; }
    }
    if (showingMentions && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        mentions.move(event.key === "ArrowDown" ? 1 : -1);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        insertMention(mentions.options[mentions.index].userId);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        mentions.close();
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void send();
    }
  }

  const isOffline = connectionState === "offline" || connectionState === "sync-error";
  const isDisabled = Boolean(isSecondaryTab);

  return (
    <div className={styles.composerWrap}>
      {replyTo ? (
        <div className={styles.composerReply}>
          <Reply aria-hidden="true" />
          <span><strong>Replying to {replyTo.senderName}</strong><small>{replyTo.body || replyTo.attachment?.name || "Message"}</small></span>
          <button type="button" onClick={onCancelReply} aria-label="Cancel reply" title="Cancel reply"><X aria-hidden="true" /></button>
        </div>
      ) : null}
      {isOffline ? (
        <div className={styles.composerNotice} id={hintId} role="status">
          <WifiOff aria-hidden="true" />
          <span>You’re offline. Keep writing; sends may need a retry after reconnecting.</span>
        </div>
      ) : null}
      {isSecondaryTab ? (
        <div className={styles.composerNotice} id={hintId} role="status">
          <WifiOff aria-hidden="true" />
          <span>Sending is available in the Delima tab that is syncing this account.</span>
        </div>
      ) : null}
      {error ? (
        <div className={styles.composerError} id={errorId} role="alert">
          <AlertCircle aria-hidden="true" />
          {error}
        </div>
      ) : null}
      {selectedFile ? (
        <div className={styles.composerAttachment}>
          {previewUrl ? (
            // This URL represents only the locally selected file and is revoked on removal.
            // eslint-disable-next-line @next/next/no-img-element
            <img src={previewUrl} alt="" />
          ) : (
            <span className={styles.composerFileIcon}>{isSafeInlineImage(selectedFile.type) ? <ImageIcon aria-hidden="true" /> : <File aria-hidden="true" />}</span>
          )}
          <span><strong>{selectedFile.name}</strong><small>{formatFileSize(selectedFile.size)}{sending ? ` · ${uploadProgress === undefined ? "Encrypting…" : `Uploading ${uploadProgress}%`}` : ""}</small></span>
          {sending && uploadProgress !== undefined ? <progress max={100} value={uploadProgress} aria-label={`Upload ${uploadProgress}% complete`} /> : null}
          <button type="button" onClick={removeFile} aria-label={sending ? "Cancel attachment upload" : "Remove attachment"} title={sending ? "Cancel upload" : "Remove attachment"}><X aria-hidden="true" /></button>
        </div>
      ) : null}
      {formatting && !replyTo && !selectedFile ? <div className={styles.workspaceActions} aria-label="Text formatting">
        {([["Bold", "**"], ["Italic", "_"], ["Strikethrough", "~~"], ["Code", "`"]] as const).map(([label, marker]) => (
          <button type="button" className={styles.secondaryButton} key={label} onMouseDown={(event) => event.preventDefault()}
            onClick={() => wrapSelection(marker)}>{label}</button>
        ))}
        <button type="button" className={styles.secondaryButton} onMouseDown={(event) => event.preventDefault()} onClick={() => wrapSelection("> ", "")}>Quote</button>
        <button type="button" className={styles.secondaryButton} onMouseDown={(event) => event.preventDefault()} onClick={() => wrapSelection("```\n", "\n```")}>Code block</button>
      </div> : null}
      <div className={styles.composerBox}>
        {showingEmoji ? (
          <div role="listbox" id={listId} aria-label="Emoji suggestions" className={styles.mentionList}>
            {emojiSuggestions.options.map((option, index) => <button type="button" key={`${option.unicode}-${option.shortcode}`} id={`${listId}-${index}`} role="option" tabIndex={-1} aria-selected={index === emojiSuggestions.index}
              ref={(element) => { if (index === emojiSuggestions.index) element?.scrollIntoView?.({ block: "nearest" }); }}
              onMouseDown={(event) => event.preventDefault()} onClick={() => insertSuggestedEmoji(option.unicode)}>
              <span className={styles.emojiSuggestionIcon} aria-hidden="true">{option.unicode}</span><span><strong>{option.label}</strong><small>:{option.shortcode}:</small></span>
            </button>)}
          </div>
        ) : showingMentions ? (
          <div role="listbox" id={listId} aria-label="Mention someone" className={styles.mentionList}>
            {mentions.options.map(({ userId, displayName, avatarUrl }, index) => (
              <button
                type="button"
                key={userId}
                id={`${listId}-${index}`}
                role="option"
                tabIndex={-1}
                aria-selected={index === mentions.index}
                ref={(element) => {
                  if (index === mentions.index) element?.scrollIntoView?.({ block: "nearest" });
                }}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => insertMention(userId)}
              >
                <Avatar name={displayName || userId} src={avatarUrl} size="small" />
                <span><strong>{displayName || userId}</strong><small>{userId}</small></span>
              </button>
            ))}
          </div>
        ) : null}
        {onSendAttachment ? (
          <>
            <input
              ref={fileInputRef}
              className={styles.srOnly}
              type="file"
              tabIndex={-1}
              onChange={(event) => {
                chooseFile(event.currentTarget.files?.[0]);
                event.currentTarget.value = "";
              }}
            />
            <button
              type="button"
              className={styles.composerAction}
              disabled={sending || isDisabled || recording}
              aria-label="Attach a file"
              title="Attach a file"
              onClick={() => openFilePicker("")}
            >
              <Paperclip aria-hidden="true" />
            </button>
          </>
        ) : null}
        <label className={styles.srOnly} htmlFor={`composer-${conversation.id}`}>Message {conversation.name}</label>
        <textarea
          ref={textareaRef}
          data-delima-composer
          id={`composer-${conversation.id}`}
          rows={1}
          value={draft}
          placeholder={selectedFile ? "Add a caption (optional)" : `Message ${conversation.name}`}
          aria-describedby={error ? errorId : isOffline || isSecondaryTab ? hintId : undefined}
          disabled={isDisabled}
          aria-autocomplete="list"
          aria-controls={showingEmoji || showingMentions ? listId : undefined}
          aria-activedescendant={showingEmoji ? `${listId}-${emojiSuggestions.index}` : showingMentions ? `${listId}-${mentions.index}` : undefined}
          onChange={(event) => {
            mentions.update(event.currentTarget);
            emojiSuggestions.update(event.currentTarget);
            updateDraft(event.currentTarget.value);
          }}
          onClick={(event) => { mentions.update(event.currentTarget); emojiSuggestions.update(event.currentTarget); }}
          onKeyUp={(event) => {
            if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) { mentions.update(event.currentTarget); emojiSuggestions.update(event.currentTarget); }
          }}
          onKeyDown={handleKeyDown}
          onPaste={(event) => {
            if (!onSendAttachment || sending || isDisabled || recording) return;
            const clipboard = event.clipboardData;
            const file = Array.from(clipboard.files).find(({ type }) => isSafeInlineImage(type))
              ?? Array.from(clipboard.items).find(({ kind, type }) => kind === "file" && isSafeInlineImage(type))?.getAsFile();
            if (!file) return;
            event.preventDefault();
            chooseFile(file.name ? file : new globalThis.File([file], `clipboard-image.${file.type.split("/")[1]}`, { type: file.type }));
          }}
          onFocus={() => onTypingChange?.(draft.trim().length > 0)}
          onBlur={() => { mentions.close(); emojiSuggestions.close(); onTypingChange?.(false); }}
        />
        {gifsEnabled ? <button type="button" className={`${styles.composerAction} ${styles.gifButton}`} disabled={sending || isDisabled}
          aria-label="Find a GIF" aria-haspopup="dialog" title="Find a GIF" onClick={() => setGifOpen(true)}>GIF</button> : null}
        <button type="button" className={styles.composerAction} disabled={sending || isDisabled}
          aria-label="Insert emoji" aria-haspopup="dialog" title="Insert emoji" onClick={() => setEmojiOpen(true)}>
          <Smile aria-hidden="true" />
        </button>
        {onSendFormatted ? <button type="button" className={styles.composerAction} disabled={sending || isDisabled || Boolean(replyTo || selectedFile)}
          aria-label="Format message" aria-pressed={formatting} title="Format message" onClick={() => setFormatting((value) => !value)}><Type aria-hidden="true" /></button> : null}
        {onSendAttachment && typeof MediaRecorder !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function" ? (
          <button ref={recordButtonRef} type="button" className={styles.composerAction} disabled={sending || isDisabled || Boolean(selectedFile)}
            aria-label={recording ? "Stop recording" : "Record voice message"} title={recording ? "Stop recording" : "Record voice message"}
            onClick={() => void recordVoice()}>{recording ? <Square aria-hidden="true" /> : <Mic aria-hidden="true" />}</button>
        ) : null}
        <button
          ref={sendButtonRef}
          type="button"
          className={styles.sendButton}
          disabled={isDisabled || (!draft.trim() && !selectedFile) || sending || recording}
          aria-label={selectedFile ? "Send attachment" : "Send message"}
          title={selectedFile ? "Send attachment" : "Send message (Enter)"}
          onClick={() => void send()}
        >
          {sending ? <LoaderCircle className={styles.spin} aria-hidden="true" /> : <Send aria-hidden="true" />}
        </button>
      </div>
      <span className={styles.composerHint}>@ to mention · : for emoji · Enter to send · Shift+Enter for a new line</span>
      {emojiOpen && !isDisabled ? <EmojiPicker title="Insert emoji" onSelect={insertEmoji} onClose={() => setEmojiOpen(false)} /> : null}
      {gifsEnabled && gifOpen && !isDisabled ? <GifPicker onSelect={insertGif} onClose={() => setGifOpen(false)} /> : null}
    </div>
  );
}
