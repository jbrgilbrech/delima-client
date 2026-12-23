"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { LogOut, UserPlus, UsersRound, X } from "lucide-react";
import type { ModerationMember } from "@/src/domain/room-moderation";
import { Avatar } from "./Avatar";
import { UserPicker } from "./UserPicker";
import type { ConversationViewModel, DelimaActions, UserDirectoryItemViewModel } from "./types";
import styles from "./DelimaApp.module.css";

export function PeopleMenu({ conversation, currentUserId, actions, canManage, canLeave = canManage }: {
  conversation: ConversationViewModel;
  currentUserId: string;
  actions: DelimaActions;
  canManage: boolean;
  canLeave?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [members, setMembers] = useState<readonly ModerationMember[]>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [adding, setAdding] = useState(false);
  const [confirm, setConfirm] = useState<ModerationMember | "leave">();
  const [busy, setBusy] = useState(false);
  const wrapper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const request = useRef(0);

  const load = useCallback(async () => {
    if (!actions.onReadRoomModeration) return;
    const id = ++request.current;
    setLoading(true);
    setError("");
    try {
      const result = await actions.onReadRoomModeration(conversation.id);
      if (request.current === id) setMembers(result.members.filter((member) => member.membership === "join" || member.membership === "invite"));
    } catch {
      if (request.current === id) setError("Couldn’t load people. Try again.");
    } finally {
      if (request.current === id) setLoading(false);
    }
  }, [actions, conversation.id]);

  useEffect(() => {
    if (!open) return;
    const requestRef = request;
    const unwatch = actions.onWatchRoomPower?.(conversation.id, () => void load());
    function outside(event: PointerEvent) {
      if (!wrapper.current?.contains(event.target as Node)) setOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") { event.preventDefault(); setOpen(false); trigger.current?.focus(); }
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      requestRef.current++;
      unwatch?.();
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open, load, actions, conversation.id]);

  async function invite(user: UserDirectoryItemViewModel) {
    if (!actions.onInviteUser || busy) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await actions.onInviteUser(conversation.id, user.userId);
      setNotice(`Invitation sent to ${user.displayName ?? user.userId}.`);
      setAdding(false);
      await load();
    } catch { setError(`Couldn’t invite ${user.displayName ?? user.userId}. Please try again.`); }
    finally { setBusy(false); }
  }

  async function applyConfirmation() {
    if (!confirm || busy) return;
    setBusy(true); setError(""); setNotice("");
    try {
      if (confirm === "leave") {
        await actions.onLeaveRoom?.(conversation.id);
        setOpen(false);
      } else {
        await actions.onModerateRoom?.(conversation.id, { type: "kick", userId: confirm.userId });
        setNotice(`${confirm.name} was removed.`);
        setConfirm(undefined);
        await load();
      }
    } catch { setError(confirm === "leave" ? "Couldn’t leave this chat. Please try again." : "Couldn’t remove this person. Your permissions may have changed."); }
    finally { setBusy(false); }
  }

  const presence = new Map((conversation.participantPresence ?? []).map((person) => [person.userId, person]));
  return <div className={styles.peopleMenuWrap} ref={wrapper}>
    <button ref={trigger} type="button" className={styles.peopleTrigger} aria-label="People" title="People" aria-expanded={open} aria-controls={open ? "chat-people-menu" : undefined} onClick={() => { if (!open) { setMembers(undefined); void load(); } setOpen(!open); setConfirm(undefined); setAdding(false); setNotice(""); }}>
      <UsersRound aria-hidden="true" /><span aria-hidden="true" className={styles.peoplePlus}>+</span>{conversation.participantCount !== undefined ? <span>{conversation.participantCount}</span> : null}
    </button>
    {open ? <div id="chat-people-menu" className={styles.peoplePanel} role="region" aria-label="Chat people">
      <h2>People{conversation.participantCount !== undefined ? ` (${conversation.participantCount})` : ""}</h2>
      {loading && !members ? <p className={styles.peopleMessage} role="status">Loading people…</p> : null}
      {members ? <ul className={styles.peopleList}>
        <li><Avatar name="You" size="small" /><span className={styles.peopleName}><strong>You</strong><small>Current account</small></span></li>
        {members.map((member) => {
          const person = presence.get(member.userId);
          return <li key={member.userId}>
            <Avatar name={member.name} src={person?.avatarUrl} size="small" presence={person?.state === "unknown" ? undefined : person?.state} />
            <span className={styles.peopleName}><strong title={member.userId}>{member.name}</strong>{member.membership === "invite" ? <small>Invited</small> : null}</span>
            {canManage && actions.onModerateRoom && member.actions.includes("kick") ? <button type="button" className={styles.peopleRemove} aria-label={`Remove ${member.name}`} title={`Remove ${member.name}`} onClick={() => { setConfirm(member); setAdding(false); }}><X aria-hidden="true" /></button> : null}
          </li>;
        })}
      </ul> : null}
      {error ? <p className={styles.peopleError} role="alert">{error} {!loading ? <button type="button" onClick={() => void load()}>Retry</button> : null}</p> : null}
      {notice ? <p className={styles.peopleMessage} role="status">{notice}</p> : null}
      {confirm ? <div className={styles.peopleConfirm}><p>{confirm === "leave" ? "Leave this chat?" : `Remove ${confirm.name} from this chat?`}</p><div><button type="button" disabled={busy} onClick={() => setConfirm(undefined)}>Cancel</button><button type="button" disabled={busy} onClick={() => void applyConfirmation()}>{busy ? "Please wait…" : confirm === "leave" ? "Leave" : "Remove"}</button></div></div> : null}
      {adding ? <div className={styles.peopleAdd}><UserPicker label="Add people" onSearchUsers={actions.onSearchUsers} selectedUserIds={[currentUserId, ...(members ?? []).map((member) => member.userId)]} onSelect={(user) => void invite(user)} />{busy ? <p role="status">Sending invitation…</p> : null}</div> : null}
      <div className={styles.peopleActions}>
        {canManage && actions.onInviteUser ? <button type="button" disabled={busy} onClick={() => { setAdding(!adding); setConfirm(undefined); setError(""); }}><UserPlus aria-hidden="true" />{adding ? "Cancel adding" : "Add people"}</button> : null}
        {canLeave && actions.onLeaveRoom ? <button type="button" disabled={busy} onClick={() => { setConfirm("leave"); setAdding(false); setError(""); }}><LogOut aria-hidden="true" />Leave chat</button> : null}
      </div>
    </div> : null}
  </div>;
}
