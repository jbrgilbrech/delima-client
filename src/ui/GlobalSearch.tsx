"use client";

import {
  type ButtonHTMLAttributes,
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertCircle,
  ArrowRight,
  Check,
  File,
  LoaderCircle,
  MessageSquare,
  Paperclip,
  Search,
  X,
} from "lucide-react";
import { Avatar } from "./Avatar";
import { useModalFocus } from "./useModalFocus";
import type {
  ConversationListItemViewModel,
  ConversationViewModel,
  GlobalSearchFilters,
  GlobalSearchRequest,
  GlobalSearchResponseViewModel,
  GlobalSearchResultKind,
  GlobalSearchResultViewModel,
  SearchScope,
} from "./types";
import styles from "./DelimaApp.module.css";

const REMOTE_SEARCH_MIN_LENGTH = 2;
const SEARCH_DEBOUNCE_MS = 180;
const QUICK_SEARCH_LIMIT = 18;
const FULL_SEARCH_LIMIT = 60;

type DatePreset = "any" | "today" | "week" | "month" | "year";

interface GlobalSearchProps {
  conversations: readonly ConversationListItemViewModel[];
  activeConversation?: ConversationViewModel;
  blockedUserIds?: readonly string[];
  onSearch?(request: GlobalSearchRequest): Promise<GlobalSearchResponseViewModel>;
  onOpenConversation(conversationId: string, messageId?: string): void;
  onOpenResult?(result: GlobalSearchResultViewModel): void | Promise<void>;
}

interface SearchRequestState {
  response?: GlobalSearchResponseViewModel;
  loading: boolean;
  loadingMore: boolean;
  error?: string;
  retry(): void;
  loadMore(): void;
}

interface SearchResultOpenFailure {
  result: GlobalSearchResultViewModel;
  message: string;
}

const searchScopes: readonly { value: SearchScope; label: string }[] = [
  { value: "all", label: "All" },
  { value: "messages", label: "Messages" },
  { value: "people", label: "People" },
  { value: "conversations", label: "Conversations" },
  { value: "files", label: "Files" },
];

export function GlobalSearch({
  conversations,
  activeConversation,
  blockedUserIds = [],
  onSearch,
  onOpenConversation,
  onOpenResult,
}: GlobalSearchProps) {
  const searchRef = useRef<HTMLInputElement>(null);
  const searchBoxRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [quickOpen, setQuickOpen] = useState(false);
  const [fullOpen, setFullOpen] = useState(false);
  const [activeQuickResult, setActiveQuickResult] = useState(-1);
  const [scope, setScope] = useState<SearchScope>("all");
  const [from, setFrom] = useState("");
  const [conversationId, setConversationId] = useState("");
  const [datePreset, setDatePreset] = useState<DatePreset>("any");
  const [hasAttachment, setHasAttachment] = useState(false);
  const [openingResultKey, setOpeningResultKey] = useState<string>();
  const openingResultRef = useRef<string | undefined>(undefined);
  const [resultOpenFailure, setResultOpenFailure] =
    useState<SearchResultOpenFailure>();

  const trimmedQuery = query.trim();
  const blockedUserSet = useMemo(
    () => new Set(blockedUserIds),
    [blockedUserIds],
  );
  const privacyRevision = useMemo(
    () => [...blockedUserSet].sort().join("\u0000"),
    [blockedUserSet],
  );
  const filters = useMemo(
    () => searchFilters(from, conversationId, datePreset, hasAttachment),
    [conversationId, datePreset, from, hasAttachment],
  );
  const rawLocalResults = useMemo(
    () => searchLocalData(trimmedQuery, conversations, activeConversation),
    [activeConversation, conversations, trimmedQuery],
  );
  const effectiveFilters =
    fullOpen &&
    (scope === "all" || scope === "messages" || scope === "files")
      ? filters
      : EMPTY_FILTERS;
  const localResults = useMemo(
    () =>
      fullOpen
        ? filterLocalResults(rawLocalResults, scope, effectiveFilters)
        : rawLocalResults,
    [effectiveFilters, fullOpen, rawLocalResults, scope],
  );
  const remote = useRemoteSearch({
    enabled: Boolean(trimmedQuery),
    query: trimmedQuery,
    scope: fullOpen ? scope : "all",
    filters: effectiveFilters,
    limit: fullOpen ? FULL_SEARCH_LIMIT : QUICK_SEARCH_LIMIT,
    onSearch,
    privacyRevision,
  });
  const results = useMemo(
    () =>
      filterByScope(
        mergeSearchResults(remote.response?.results ?? [], localResults),
        fullOpen ? scope : "all",
      ).filter((result) => !result.userId || !blockedUserSet.has(result.userId)),
    [blockedUserSet, fullOpen, localResults, remote.response?.results, scope],
  );
  const quickGroups = useMemo(() => quickResultGroups(results), [results]);
  const quickOptions = useMemo(
    () => quickGroups.flatMap((group) => group.results),
    [quickGroups],
  );

  useEffect(() => {
    function handleGlobalShortcut(event: globalThis.KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLocaleLowerCase() === "k") {
        event.preventDefault();
        if (fullOpen) return;
        setQuickOpen(true);
        searchRef.current?.focus();
      }
    }
    window.addEventListener("keydown", handleGlobalShortcut);
    return () => window.removeEventListener("keydown", handleGlobalShortcut);
  }, [fullOpen]);

  useEffect(() => {
    if (!quickOpen || fullOpen) return;
    function closeOnOutsidePointer(event: PointerEvent) {
      if (openingResultRef.current) return;
      if (!searchBoxRef.current?.contains(event.target as Node)) {
        setQuickOpen(false);
        setActiveQuickResult(-1);
      }
    }
    window.addEventListener("pointerdown", closeOnOutsidePointer);
    return () => window.removeEventListener("pointerdown", closeOnOutsidePointer);
  }, [fullOpen, quickOpen]);

  const safeActiveQuickResult =
    activeQuickResult >= 0 && activeQuickResult < quickOptions.length
      ? activeQuickResult
      : -1;

  const openResult = useCallback(
    (result: GlobalSearchResultViewModel) => {
      if (openingResultRef.current) return;
      const resultKey = searchResultIdentity(result);
      const openedFromFullSearch = fullOpen;
      openingResultRef.current = resultKey;
      setOpeningResultKey(resultKey);
      setResultOpenFailure(undefined);

      function finishOpening() {
        if (openingResultRef.current !== resultKey) return;
        openingResultRef.current = undefined;
        setOpeningResultKey(undefined);
        setResultOpenFailure(undefined);
        setQuickOpen(false);
        setFullOpen(false);
        setActiveQuickResult(-1);
      }

      function failOpening() {
        if (openingResultRef.current !== resultKey) return;
        openingResultRef.current = undefined;
        setOpeningResultKey(undefined);
        setResultOpenFailure({
          result,
          message: `Delima couldn’t open ${result.title}. The result may have moved or may not be available yet.`,
        });
        setFullOpen(openedFromFullSearch);
        setQuickOpen(!openedFromFullSearch);
      }

      try {
        if (onOpenResult) {
          const opening = onOpenResult(result);
          if (isPromiseLike(opening)) {
            void opening.then(finishOpening, failOpening);
          } else {
            finishOpening();
          }
          return;
        }
        const fallbackConversationId =
          result.conversationId ??
          (result.kind === "conversation" ? result.id : undefined);
        if (!fallbackConversationId) {
          failOpening();
          return;
        }
        onOpenConversation(fallbackConversationId, result.messageId);
        finishOpening();
      } catch {
        failOpening();
      }
    },
    [fullOpen, onOpenConversation, onOpenResult],
  );

  function openFullSearch() {
    if (!trimmedQuery) return;
    setQuickOpen(false);
    setActiveQuickResult(-1);
    setFullOpen(true);
  }

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (openingResultRef.current) {
      if (
        event.key === "Enter" ||
        event.key === "Escape" ||
        event.key === "ArrowDown" ||
        event.key === "ArrowUp"
      ) {
        event.preventDefault();
      }
      return;
    }
    if (event.key === "ArrowDown" && quickOptions.length) {
      event.preventDefault();
      setQuickOpen(true);
      setActiveQuickResult((current) =>
        current < 0 || current >= quickOptions.length
          ? 0
          : Math.min(current + 1, quickOptions.length - 1),
      );
      return;
    }
    if (event.key === "ArrowUp" && quickOptions.length) {
      event.preventDefault();
      setQuickOpen(true);
      setActiveQuickResult((current) =>
        current <= 0 || current >= quickOptions.length
          ? quickOptions.length - 1
          : current - 1,
      );
      return;
    }
    if (event.key === "Enter" && trimmedQuery) {
      event.preventDefault();
      const selected = quickOptions[safeActiveQuickResult];
      if (selected) openResult(selected);
      else openFullSearch();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      if (quickOpen) {
        setQuickOpen(false);
        setActiveQuickResult(-1);
      } else {
        setQuery("");
      }
    }
  }

  return (
    <>
      <div
        ref={searchBoxRef}
        className={styles.globalSearch}
        data-open={quickOpen && Boolean(trimmedQuery)}
      >
        <Search aria-hidden="true" />
        <label className={styles.srOnly} htmlFor="delima-global-search">
          Search
        </label>
        <input
          ref={searchRef}
          id="delima-global-search"
          type="search"
          role="combobox"
          aria-expanded={quickOpen && Boolean(trimmedQuery)}
          aria-controls="delima-search-results"
          aria-autocomplete="list"
          aria-activedescendant={
            quickOpen && safeActiveQuickResult >= 0
              ? `delima-search-result-${safeActiveQuickResult}`
              : undefined
          }
          placeholder="Search"
          autoComplete="off"
          value={query}
          disabled={Boolean(openingResultKey)}
          onFocus={() => setQuickOpen(true)}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setResultOpenFailure(undefined);
            setActiveQuickResult(-1);
            setQuickOpen(true);
          }}
          onKeyDown={handleSearchKeyDown}
        />
        {remote.loading && !fullOpen ? (
          <LoaderCircle
            className={`${styles.searchInputSpinner} ${styles.spin}`}
            aria-label="Searching"
          />
        ) : null}
        <kbd aria-hidden="true">⌘ K</kbd>
        {query ? (
          <button
            type="button"
            aria-label="Clear search"
            title="Clear search"
            disabled={Boolean(openingResultKey)}
            onClick={() => {
              setQuery("");
              setResultOpenFailure(undefined);
              setActiveQuickResult(-1);
              searchRef.current?.focus();
            }}
          >
            <X aria-hidden="true" />
          </button>
        ) : null}

        {quickOpen && trimmedQuery && !fullOpen ? (
          <QuickSearchResults
            query={trimmedQuery}
            groups={quickGroups}
            activeResult={safeActiveQuickResult}
            loading={remote.loading}
            error={remote.error}
            incomplete={remote.response?.incomplete}
            indexMessage={remote.response?.indexStatus?.message}
            openingResultKey={openingResultKey}
            openFailure={resultOpenFailure}
            onActivate={openResult}
            onRetryOpen={() => {
              if (resultOpenFailure) openResult(resultOpenFailure.result);
            }}
            onActiveResultChange={setActiveQuickResult}
            onSeeAll={openFullSearch}
          />
        ) : null}
      </div>

      {fullOpen ? (
        <FullSearchDialog
          query={query}
          scope={scope}
          filters={filters}
          from={from}
          conversationId={conversationId}
          datePreset={datePreset}
          hasAttachment={hasAttachment}
          conversations={conversations}
          results={results}
          response={remote.response}
          loading={remote.loading}
          loadingMore={remote.loadingMore}
          error={remote.error}
          openingResultKey={openingResultKey}
          openFailure={resultOpenFailure}
          searchInputRef={searchRef}
          onQueryChange={(value) => {
            setResultOpenFailure(undefined);
            setQuery(value);
          }}
          onScopeChange={(value) => {
            setResultOpenFailure(undefined);
            setScope(value);
          }}
          onFromChange={(value) => {
            setResultOpenFailure(undefined);
            setFrom(value);
          }}
          onConversationChange={(value) => {
            setResultOpenFailure(undefined);
            setConversationId(value);
          }}
          onDatePresetChange={(value) => {
            setResultOpenFailure(undefined);
            setDatePreset(value);
          }}
          onHasAttachmentChange={(value) => {
            setResultOpenFailure(undefined);
            setHasAttachment(value);
          }}
          onActivate={openResult}
          onRetryOpen={() => {
            if (resultOpenFailure) openResult(resultOpenFailure.result);
          }}
          onRetry={remote.retry}
          onLoadMore={remote.loadMore}
          onClose={() => {
            if (openingResultRef.current) return;
            setFullOpen(false);
            setQuickOpen(false);
          }}
        />
      ) : null}
    </>
  );
}

function QuickSearchResults({
  query,
  groups,
  activeResult,
  loading,
  error,
  incomplete,
  indexMessage,
  openingResultKey,
  openFailure,
  onActivate,
  onRetryOpen,
  onActiveResultChange,
  onSeeAll,
}: {
  query: string;
  groups: readonly SearchResultGroup[];
  activeResult: number;
  loading: boolean;
  error?: string;
  incomplete?: boolean;
  indexMessage?: string;
  openingResultKey?: string;
  openFailure?: SearchResultOpenFailure;
  onActivate(result: GlobalSearchResultViewModel): void;
  onRetryOpen(): void;
  onActiveResultChange(index: number): void;
  onSeeAll(): void;
}) {
  let optionIndex = 0;
  const hasResults = groups.some((group) => group.results.length);

  return (
    <div className={styles.searchResults}>
      <div
        id="delima-search-results"
        role="listbox"
        aria-label="Search suggestions"
        className={styles.quickSearchList}
      >
        {groups.map((group) => (
          <section
            className={styles.quickSearchGroup}
            role="group"
            aria-labelledby={`delima-quick-${group.id}`}
            key={group.id}
          >
            <h2 id={`delima-quick-${group.id}`}>{group.label}</h2>
            {group.results.map((result) => {
              const currentIndex = optionIndex++;
              return (
                <SearchResultButton
                  key={`${result.kind}:${result.id}`}
                  result={result}
                  query={query}
                  id={`delima-search-result-${currentIndex}`}
                  role="option"
                  aria-selected={currentIndex === activeResult}
                  compact
                  pending={openingResultKey === searchResultIdentity(result)}
                  disabled={Boolean(openingResultKey)}
                  onMouseEnter={() => onActiveResultChange(currentIndex)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onActivate(result)}
                />
              );
            })}
          </section>
        ))}
        {!hasResults ? (
          <div className={styles.noSearchResults} role="status">
            {loading
              ? "Searching messages, people, and conversations…"
              : `No matches for “${query}”.`}
          </div>
        ) : null}
      </div>

      {openFailure ? (
        <ResultOpenError
          failure={openFailure}
          compact
          onRetry={onRetryOpen}
        />
      ) : error ? (
        <p className={styles.quickSearchNotice} role="status">
          Showing results available on this device.
        </p>
      ) : incomplete || indexMessage ? (
        <p className={styles.quickSearchNotice} role="status">
          {indexMessage ?? "More message history is still being indexed."}
        </p>
      ) : null}

      <button
        type="button"
        className={styles.seeAllSearchResults}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onSeeAll}
      >
        <span>See all results for “{query}”</span>
        <ArrowRight aria-hidden="true" />
      </button>
    </div>
  );
}

function FullSearchDialog({
  query,
  scope,
  filters,
  from,
  conversationId,
  datePreset,
  hasAttachment,
  conversations,
  results,
  response,
  loading,
  loadingMore,
  error,
  openingResultKey,
  openFailure,
  searchInputRef,
  onQueryChange,
  onScopeChange,
  onFromChange,
  onConversationChange,
  onDatePresetChange,
  onHasAttachmentChange,
  onActivate,
  onRetryOpen,
  onRetry,
  onLoadMore,
  onClose,
}: {
  query: string;
  scope: SearchScope;
  filters: GlobalSearchFilters;
  from: string;
  conversationId: string;
  datePreset: DatePreset;
  hasAttachment: boolean;
  conversations: readonly ConversationListItemViewModel[];
  results: readonly GlobalSearchResultViewModel[];
  response?: GlobalSearchResponseViewModel;
  loading: boolean;
  loadingMore: boolean;
  error?: string;
  openingResultKey?: string;
  openFailure?: SearchResultOpenFailure;
  searchInputRef: RefObject<HTMLInputElement | null>;
  onQueryChange(value: string): void;
  onScopeChange(value: SearchScope): void;
  onFromChange(value: string): void;
  onConversationChange(value: string): void;
  onDatePresetChange(value: DatePreset): void;
  onHasAttachmentChange(value: boolean): void;
  onActivate(result: GlobalSearchResultViewModel): void;
  onRetryOpen(): void;
  onRetry(): void;
  onLoadMore(): void;
  onClose(): void;
}) {
  const titleId = useId();
  const tabsId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const fullSearchInputRef = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { fullSearchInputRef.current?.focus(); }, []);
  const openingResult = Boolean(openingResultKey);
  useModalFocus(
    dialogRef,
    openingResult ? undefined : onClose,
    searchInputRef,
  );

  const supportsContentFilters =
    scope === "all" || scope === "messages" || scope === "files";
  const hasActiveFilters =
    Boolean(filters.from) ||
    Boolean(filters.conversationId) ||
    filters.since !== undefined ||
    Boolean(filters.hasAttachment);

  function handleTabKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    currentIndex: number,
  ) {
    if (openingResult) return;
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % searchScopes.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex =
        (currentIndex - 1 + searchScopes.length) % searchScopes.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = searchScopes.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const nextScope = searchScopes[nextIndex];
    if (!nextScope) return;
    onScopeChange(nextScope.value);
    const tabs = event.currentTarget.parentElement?.querySelectorAll<HTMLElement>(
      "[role='tab']",
    );
    tabs?.[nextIndex]?.focus();
  }

  return (
    <div
      className={`${styles.modalBackdrop} ${styles.searchModalBackdrop}`}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className={styles.fullSearchDialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <header className={styles.fullSearchHeader}>
          <div>
            <h2 id={titleId}>Search Delima</h2>
            <p>Find people, conversations, messages, and files.</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={openingResult}
            aria-label="Close search"
          >
            <X aria-hidden="true" />
          </button>
          <label className={styles.fullSearchInput}>
            <Search aria-hidden="true" />
            <span className={styles.srOnly}>Search Delima</span>
            <input
              ref={fullSearchInputRef}
              data-modal-initial-focus
              type="search"
              autoComplete="off"
              placeholder="Search"
              value={query}
              disabled={openingResult}
              onChange={(event) => onQueryChange(event.currentTarget.value)}
            />
            {loading ? (
              <LoaderCircle className={styles.spin} aria-label="Searching" />
            ) : null}
          </label>
        </header>

        <nav
          className={styles.searchTabs}
          role="tablist"
          aria-label="Search result type"
          aria-orientation="horizontal"
        >
          {searchScopes.map((option, index) => (
            <button
              type="button"
              role="tab"
              id={`${tabsId}-tab-${option.value}`}
              aria-controls={`${tabsId}-panel-${option.value}`}
              aria-selected={scope === option.value}
              tabIndex={scope === option.value ? 0 : -1}
              disabled={openingResult}
              key={option.value}
              onClick={() => onScopeChange(option.value)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
            >
              {option.label}
            </button>
          ))}
        </nav>

        {supportsContentFilters ? (
          <div className={styles.searchFilters} aria-label="Search filters">
            <label>
              <span>From</span>
              <input
                type="text"
                value={from}
                placeholder="Person"
                disabled={openingResult}
                onChange={(event) => onFromChange(event.currentTarget.value)}
              />
            </label>
            <label>
              <span>In</span>
              <select
                value={conversationId}
                disabled={openingResult}
                onChange={(event) => onConversationChange(event.currentTarget.value)}
              >
                <option value="">Everywhere</option>
                {conversations.map((conversation) => (
                  <option value={conversation.id} key={conversation.id}>
                    {conversation.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>Date</span>
              <select
                value={datePreset}
                disabled={openingResult}
                onChange={(event) =>
                  onDatePresetChange(event.currentTarget.value as DatePreset)
                }
              >
                <option value="any">Any time</option>
                <option value="today">Today</option>
                <option value="week">Past week</option>
                <option value="month">Past month</option>
                <option value="year">Past year</option>
              </select>
            </label>
            <label className={styles.searchAttachmentFilter}>
              <input
                type="checkbox"
                checked={hasAttachment}
                disabled={openingResult}
                onChange={(event) =>
                  onHasAttachmentChange(event.currentTarget.checked)
                }
              />
              <Paperclip aria-hidden="true" />
              <span>Has attachment</span>
              {hasAttachment ? <Check aria-hidden="true" /> : null}
            </label>
          </div>
        ) : null}

        {searchScopes
          .filter((option) => option.value !== scope)
          .map((option) => (
            <div
              id={`${tabsId}-panel-${option.value}`}
              role="tabpanel"
              aria-labelledby={`${tabsId}-tab-${option.value}`}
              hidden
              key={option.value}
            />
          ))}
        <div
          id={`${tabsId}-panel-${scope}`}
          className={styles.fullSearchBody}
          role="tabpanel"
          aria-labelledby={`${tabsId}-tab-${scope}`}
          tabIndex={0}
        >
          <SearchIndexNotice response={response} />

          {openFailure ? (
            <ResultOpenError
              failure={openFailure}
              onRetry={onRetryOpen}
            />
          ) : null}

          {error ? (
            <div className={styles.fullSearchError} role="alert">
              <AlertCircle aria-hidden="true" />
              <span>
                <strong>Some results couldn’t be loaded</strong>
                <small>
                  {results.length
                    ? "Results already available on this device are shown below."
                    : "Check your connection and try the search again."}
                </small>
              </span>
              <button type="button" onClick={onRetry}>Try again</button>
            </div>
          ) : null}

          {!query.trim() ? (
            <SearchEmptyState
              title="Search everything in Delima"
              detail="Enter a name, conversation, message, or filename."
            />
          ) : loading && !results.length ? (
            <SearchEmptyState
              loading
              title="Searching Delima"
              detail="Looking across messages, people, conversations, and files."
            />
          ) : !results.length ? (
            <SearchEmptyState
              title={`No ${searchScopeLabel(scope).toLocaleLowerCase()} found`}
              detail={
                hasActiveFilters
                  ? "Try removing a filter or using fewer words."
                  : `Nothing matches “${query.trim()}”. Try another name or phrase.`
              }
            />
          ) : (
            <div className={styles.fullSearchResults} role="list">
              <div className={styles.searchResultsSummary} aria-live="polite">
                <span>
                  {results.length} {results.length === 1 ? "result" : "results"}
                  {response?.incomplete ? " so far" : ""}
                </span>
                {loading ? <span>Updating…</span> : null}
              </div>
              {results.map((result) => (
                <SearchResultButton
                  key={`${result.kind}:${result.id}`}
                  result={result}
                  query={query.trim()}
                  pending={openingResultKey === searchResultIdentity(result)}
                  disabled={openingResult}
                  onClick={() => onActivate(result)}
                />
              ))}
              {response?.nextCursor ? (
                <button
                  type="button"
                  className={styles.loadMoreSearchResults}
                  disabled={loadingMore || openingResult}
                  onClick={onLoadMore}
                >
                  {loadingMore ? (
                    <LoaderCircle className={styles.spin} aria-hidden="true" />
                  ) : null}
                  {loadingMore ? "Loading more…" : "Load more results"}
                </button>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function SearchResultButton({
  result,
  query,
  compact = false,
  pending = false,
  ...buttonProps
}: {
  result: GlobalSearchResultViewModel;
  query: string;
  compact?: boolean;
  pending?: boolean;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children">) {
  const detail =
    result.conversationName ??
    result.subtitle ??
    result.userId ??
    searchResultKindLabel(result.kind);
  const snippet = result.snippet || result.subtitle;

  return (
    <button
      type="button"
      className={`${styles.searchResultItem} ${compact ? styles.searchResultCompact : ""}`}
      aria-busy={pending || undefined}
      {...buttonProps}
    >
      <SearchResultIdentity result={result} />
      <span className={styles.searchResultCopy}>
        <span className={styles.searchResultTitle}>
          <strong><HighlightedText value={result.title} query={query} /></strong>
          {!compact && result.timestamp ? (
            <time dateTime={new Date(result.timestamp).toISOString()}>
              {formatSearchTimestamp(result.timestamp)}
            </time>
          ) : null}
        </span>
        <small>{detail}</small>
        {!compact && snippet && snippet !== detail ? (
          <span className={styles.searchResultSnippet}>
            <HighlightedText value={snippet} query={query} />
          </span>
        ) : null}
      </span>
      {pending ? (
        <>
          <LoaderCircle
            className={`${styles.searchResultPending} ${styles.spin}`}
            aria-hidden="true"
          />
          <span className={styles.srOnly}>Opening</span>
        </>
      ) : !compact ? (
        <ArrowRight className={styles.searchResultArrow} aria-hidden="true" />
      ) : null}
    </button>
  );
}

function ResultOpenError({
  failure,
  compact = false,
  onRetry,
}: {
  failure: SearchResultOpenFailure;
  compact?: boolean;
  onRetry(): void;
}) {
  return (
    <div
      className={`${styles.resultOpenError} ${
        compact ? styles.resultOpenErrorCompact : ""
      }`}
      role="alert"
    >
      <AlertCircle aria-hidden="true" />
      <span>
        <strong>Couldn’t open this result</strong>
        <small>{failure.message}</small>
      </span>
      <button type="button" onClick={onRetry}>Try again</button>
    </div>
  );
}

function SearchResultIdentity({ result }: { result: GlobalSearchResultViewModel }) {
  if (result.kind === "person" || result.kind === "conversation") {
    return (
      <Avatar
        name={result.title}
        src={result.avatarUrl}
        size="small"
      />
    );
  }
  const Icon = result.kind === "file" ? File : MessageSquare;
  return (
    <span
      className={`${styles.searchResultIcon} ${
        result.kind === "file" ? styles.searchResultFileIcon : ""
      }`}
      aria-hidden="true"
    >
      <Icon />
    </span>
  );
}

function HighlightedText({ value, query }: { value: string; query: string }) {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return value;
  const index = value.toLocaleLowerCase().indexOf(normalizedQuery);
  if (index < 0) return value;
  return (
    <>
      {value.slice(0, index)}
      <mark>{value.slice(index, index + normalizedQuery.length)}</mark>
      {value.slice(index + normalizedQuery.length)}
    </>
  );
}

function SearchIndexNotice({
  response,
}: {
  response?: GlobalSearchResponseViewModel;
}) {
  const status = response?.indexStatus;
  if (!status && !response?.incomplete) return null;
  if (status?.state === "ready" && !response?.incomplete) return null;

  const progress =
    status?.progress === undefined
      ? undefined
      : Math.round(Math.max(0, Math.min(1, status.progress)) * 100);
  const message =
    status?.message ??
    (status?.state === "unavailable"
      ? "Older encrypted messages aren’t available for search on this device."
      : status?.state === "partial"
        ? "Some older message history is not searchable yet."
        : "Indexing older message history in the background.");

  return (
    <div className={styles.searchIndexNotice} role="status">
      {status?.state === "unavailable" ? (
        <AlertCircle aria-hidden="true" />
      ) : (
        <LoaderCircle
          className={status?.state === "indexing" ? styles.spin : undefined}
          aria-hidden="true"
        />
      )}
      <span>
        <strong>
          {status?.state === "unavailable"
            ? "Search history is limited"
            : progress === undefined
              ? "Preparing message history"
              : `Indexing message history · ${progress}%`}
        </strong>
        <small>{message}</small>
        {progress !== undefined ? (
          <progress max={100} value={progress} aria-label="Message history indexing progress" />
        ) : null}
      </span>
    </div>
  );
}

function SearchEmptyState({
  title,
  detail,
  loading = false,
}: {
  title: string;
  detail: string;
  loading?: boolean;
}) {
  return (
    <div className={styles.searchEmptyState} role="status">
      <span aria-hidden="true">
        {loading ? <LoaderCircle className={styles.spin} /> : <Search />}
      </span>
      <strong>{title}</strong>
      <p>{detail}</p>
    </div>
  );
}

function useRemoteSearch({
  enabled,
  query,
  scope,
  filters,
  limit,
  onSearch,
  privacyRevision,
}: {
  enabled: boolean;
  query: string;
  scope: SearchScope;
  filters: GlobalSearchFilters;
  limit: number;
  onSearch?: (request: GlobalSearchRequest) => Promise<GlobalSearchResponseViewModel>;
  privacyRevision: string;
}): SearchRequestState {
  const [response, setResponse] = useState<GlobalSearchResponseViewModel>();
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string>();
  const [retryRevision, setRetryRevision] = useState(0);
  const sequence = useRef(0);
  const moreController = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    const normalizedQuery = query.trim();
    const currentSequence = ++sequence.current;
    moreController.current?.abort();
    const controller = new AbortController();
    const canSearch =
      enabled &&
      Boolean(onSearch) &&
      normalizedQuery.length >= REMOTE_SEARCH_MIN_LENGTH;
    const resetTimer = window.setTimeout(() => {
      if (controller.signal.aborted || currentSequence !== sequence.current) return;
      setLoadingMore(false);
      setError(undefined);
      setResponse(undefined);
      setLoading(canSearch);
    }, 0);

    if (!canSearch || !onSearch) {
      return () => {
        window.clearTimeout(resetTimer);
        controller.abort();
      };
    }

    const searchTimer = window.setTimeout(() => {
      void onSearch({
        query: normalizedQuery,
        scope,
        filters,
        limit,
        signal: controller.signal,
      })
        .then((nextResponse) => {
          if (
            controller.signal.aborted ||
            currentSequence !== sequence.current
          ) {
            return;
          }
          setResponse(nextResponse);
        })
        .catch((searchError: unknown) => {
          if (
            controller.signal.aborted ||
            currentSequence !== sequence.current
          ) {
            return;
          }
          setError(searchErrorMessage(searchError));
        })
        .finally(() => {
          if (
            !controller.signal.aborted &&
            currentSequence === sequence.current
          ) {
            setLoading(false);
          }
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(resetTimer);
      window.clearTimeout(searchTimer);
      controller.abort();
    };
  }, [
    enabled,
    filters,
    limit,
    onSearch,
    query,
    privacyRevision,
    retryRevision,
    scope,
  ]);

  useEffect(
    () => () => {
      moreController.current?.abort();
    },
    [],
  );

  const loadMore = useCallback(() => {
    const cursor = response?.nextCursor;
    const normalizedQuery = query.trim();
    if (!cursor || !onSearch || loadingMore || !normalizedQuery) return;

    moreController.current?.abort();
    const controller = new AbortController();
    moreController.current = controller;
    const currentSequence = sequence.current;
    setLoadingMore(true);
    setError(undefined);
    void onSearch({
      query: normalizedQuery,
      scope,
      filters,
      limit,
      cursor,
      signal: controller.signal,
    })
      .then((nextResponse) => {
        if (
          controller.signal.aborted ||
          currentSequence !== sequence.current
        ) {
          return;
        }
        setResponse((current) => ({
          ...nextResponse,
          results: mergeSearchResults(
            current?.results ?? [],
            nextResponse.results,
          ),
          incomplete: nextResponse.incomplete ?? current?.incomplete,
          indexStatus: nextResponse.indexStatus ?? current?.indexStatus,
        }));
      })
      .catch((searchError: unknown) => {
        if (
          controller.signal.aborted ||
          currentSequence !== sequence.current
        ) {
          return;
        }
        setError(searchErrorMessage(searchError));
      })
      .finally(() => {
        if (
          !controller.signal.aborted &&
          currentSequence === sequence.current
        ) {
          setLoadingMore(false);
        }
      });
  }, [filters, limit, loadingMore, onSearch, query, response?.nextCursor, scope]);

  return {
    response,
    loading,
    loadingMore,
    error,
    retry: () => setRetryRevision((revision) => revision + 1),
    loadMore,
  };
}

interface SearchResultGroup {
  id: "people" | "conversations" | "content";
  label: string;
  results: readonly GlobalSearchResultViewModel[];
}

function quickResultGroups(
  results: readonly GlobalSearchResultViewModel[],
): readonly SearchResultGroup[] {
  const people = results.filter((result) => result.kind === "person").slice(0, 3);
  const conversations = results
    .filter((result) => result.kind === "conversation")
    .slice(0, 4);
  const content = results
    .filter((result) => result.kind === "message" || result.kind === "file")
    .slice(0, 5);
  const groups: SearchResultGroup[] = [
    { id: "people", label: "People", results: people },
    { id: "conversations", label: "Conversations", results: conversations },
    { id: "content", label: "Messages & files", results: content },
  ];
  return groups.filter((group) => group.results.length);
}

function searchLocalData(
  query: string,
  conversations: readonly ConversationListItemViewModel[],
  activeConversation?: ConversationViewModel,
): readonly GlobalSearchResultViewModel[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return [];

  const ranked: Array<{
    result: GlobalSearchResultViewModel;
    score: number;
    updatedAt: number;
  }> = [];
  const people = new Map<
    string,
    {
      name: string;
      avatarUrl?: string;
      conversationId: string;
      conversationName: string;
      updatedAt: number;
      score: number;
      isDirect: boolean;
    }
  >();

  for (const conversation of conversations) {
    const participantScore = Math.max(
      0,
      ...(conversation.participantNames ?? []).map((name) =>
        searchScore(name, normalizedQuery, 800),
      ),
    );
    const score = Math.max(
      searchScore(conversation.name, normalizedQuery, 1_100),
      participantScore,
      searchScore(conversation.preview ?? "", normalizedQuery, 550),
    );
    if (score > 0) {
      ranked.push({
        result: {
          id: conversation.id,
          kind: "conversation",
          title: conversation.name,
          subtitle:
            conversation.participantNames?.slice(0, 3).join(", ") ||
            (conversation.kind === "direct" ? "Direct message" : "Conversation"),
          snippet: conversation.preview,
          avatarUrl: conversation.avatarUrl,
          conversationId: conversation.id,
          timestamp: conversation.updatedAt,
        },
        score,
        updatedAt: conversation.updatedAt ?? 0,
      });
    }

    for (const name of conversation.participantNames ?? []) {
      const personScore = searchScore(name, normalizedQuery, 1_000);
      if (!personScore) continue;
      const key = name.trim().toLocaleLowerCase();
      const current = people.get(key);
      const isDirect = conversation.kind === "direct";
      if (
        !current ||
        (isDirect && !current.isDirect) ||
        (isDirect === current.isDirect &&
          (conversation.updatedAt ?? 0) > current.updatedAt)
      ) {
        people.set(key, {
          name,
          conversationId: conversation.id,
          conversationName: conversation.name,
          updatedAt: conversation.updatedAt ?? 0,
          score: personScore,
          isDirect,
        });
      }
    }

    if (
      conversation.preview &&
      conversation.id !== activeConversation?.id
    ) {
      const previewScore = searchScore(
        conversation.preview,
        normalizedQuery,
        650,
      );
      if (previewScore > 0) {
        ranked.push({
          result: {
            id: `preview:${conversation.id}`,
            kind: "message",
            title: conversation.name,
            subtitle: conversation.name,
            snippet: conversation.preview,
            avatarUrl: conversation.avatarUrl,
            conversationId: conversation.id,
            conversationName: conversation.name,
            timestamp: conversation.updatedAt,
          },
          score: previewScore,
          updatedAt: conversation.updatedAt ?? 0,
        });
      }
    }
  }

  for (const message of activeConversation?.messages ?? []) {
    const messageScore = Math.max(
      searchScore(message.body, normalizedQuery, 750),
      searchScore(message.senderName, normalizedQuery, 500),
    );
    if (messageScore > 0 && !message.isRedacted) {
      ranked.push({
        result: {
          id: message.id,
          kind: "message",
          title: message.senderName,
          subtitle: activeConversation?.name,
          snippet: message.body,
          avatarUrl: message.senderAvatarUrl,
          conversationId: activeConversation?.id,
          conversationName: activeConversation?.name,
          messageId: message.id,
          timestamp: message.timestamp,
          mimeType: message.attachment?.mimeType,
        },
        score: messageScore,
        updatedAt: message.timestamp,
      });
    }

    if (message.attachment) {
      const attachmentScore = Math.max(
        searchScore(message.attachment.name, normalizedQuery, 850),
        searchScore(message.body, normalizedQuery, 500),
      );
      if (attachmentScore > 0) {
        ranked.push({
          result: {
            id: `file:${message.id}`,
            kind: "file",
            title: message.attachment.name,
            subtitle: message.senderName,
            snippet: message.body,
            conversationId: activeConversation?.id,
            conversationName: activeConversation?.name,
            messageId: message.id,
            timestamp: message.timestamp,
            mimeType: message.attachment.mimeType,
          },
          score: attachmentScore,
          updatedAt: message.timestamp,
        });
      }
    }

    const senderKey = message.senderName.trim().toLocaleLowerCase();
    const senderScore = searchScore(message.senderName, normalizedQuery, 1_000);
    if (senderScore > 0 && activeConversation) {
      const current = people.get(senderKey);
      const isDirect =
        conversations.find(({ id }) => id === activeConversation.id)?.kind ===
        "direct";
      if (
        !current ||
        (isDirect && !current.isDirect) ||
        (isDirect === current.isDirect &&
          message.timestamp > current.updatedAt)
      ) {
        people.set(senderKey, {
          name: message.senderName,
          avatarUrl: message.senderAvatarUrl,
          conversationId: activeConversation.id,
          conversationName: activeConversation.name,
          updatedAt: message.timestamp,
          score: senderScore,
          isDirect,
        });
      }
    }
  }

  for (const [key, person] of people) {
    ranked.push({
      result: {
        id: `local-person:${key}`,
        kind: "person",
        title: person.name,
        subtitle: `In ${person.conversationName}`,
        avatarUrl: person.avatarUrl,
        conversationId: person.conversationId,
      },
      score: person.score,
      updatedAt: person.updatedAt,
    });
  }

  return ranked
    .sort(
      (left, right) =>
        right.score - left.score || right.updatedAt - left.updatedAt,
    )
    .map(({ result }) => result);
}

function filterByScope(
  results: readonly GlobalSearchResultViewModel[],
  scope: SearchScope,
): readonly GlobalSearchResultViewModel[] {
  if (scope === "all") return results;
  const kind: GlobalSearchResultKind =
    scope === "people"
      ? "person"
      : scope === "conversations"
        ? "conversation"
        : scope === "messages"
          ? "message"
          : "file";
  return results.filter((result) => result.kind === kind);
}

function filterLocalResults(
  results: readonly GlobalSearchResultViewModel[],
  scope: SearchScope,
  filters: GlobalSearchFilters,
): readonly GlobalSearchResultViewModel[] {
  const scoped = filterByScope(results, scope);
  const hasContentFilter =
    Boolean(filters.from) ||
    Boolean(filters.conversationId) ||
    filters.since !== undefined ||
    filters.until !== undefined ||
    Boolean(filters.hasAttachment);
  if (!hasContentFilter) return scoped;

  const normalizedFrom = filters.from?.trim().toLocaleLowerCase();
  return scoped.filter((result) => {
    if (result.kind !== "message" && result.kind !== "file") return false;
    // Conversation previews have no event id and cannot authoritatively satisfy
    // sender, date, or attachment filters.
    if (result.kind === "message" && !result.messageId) return false;
    if (
      filters.conversationId &&
      result.conversationId !== filters.conversationId
    ) {
      return false;
    }
    if (
      filters.since !== undefined &&
      (result.timestamp === undefined || result.timestamp < filters.since)
    ) {
      return false;
    }
    if (
      filters.until !== undefined &&
      (result.timestamp === undefined || result.timestamp > filters.until)
    ) {
      return false;
    }
    if (
      normalizedFrom &&
      ![result.title, result.subtitle, result.userId]
        .filter((value): value is string => Boolean(value))
        .some((value) => value.toLocaleLowerCase().includes(normalizedFrom))
    ) {
      return false;
    }
    if (
      filters.hasAttachment &&
      result.kind !== "file" &&
      !result.mimeType
    ) {
      return false;
    }
    return true;
  });
}

function mergeSearchResults(
  primary: readonly GlobalSearchResultViewModel[],
  secondary: readonly GlobalSearchResultViewModel[],
): GlobalSearchResultViewModel[] {
  const seen = new Set<string>();
  const merged: GlobalSearchResultViewModel[] = [];
  for (const result of [...primary, ...secondary]) {
    const identity = searchResultIdentity(result);
    if (seen.has(identity)) continue;
    seen.add(identity);
    merged.push(result);
  }
  return merged;
}

function searchResultIdentity(result: GlobalSearchResultViewModel): string {
  if (result.kind === "person") {
    return `person:${result.userId ?? result.title.toLocaleLowerCase()}`;
  }
  if (result.kind === "conversation") {
    return `conversation:${result.conversationId ?? result.id}`;
  }
  return `${result.kind}:${result.conversationId ?? ""}:${
    result.messageId ?? result.id
  }`;
}

function isPromiseLike(
  value: void | Promise<void>,
): value is Promise<void> {
  return (
    value !== undefined &&
    typeof (value as PromiseLike<void>).then === "function"
  );
}

const EMPTY_FILTERS: GlobalSearchFilters = Object.freeze({});

function searchFilters(
  from: string,
  conversationId: string,
  datePreset: DatePreset,
  hasAttachment: boolean,
): GlobalSearchFilters {
  const now = new Date();
  const since = new Date(now);
  if (datePreset === "today") since.setHours(0, 0, 0, 0);
  if (datePreset === "week") since.setDate(since.getDate() - 7);
  if (datePreset === "month") since.setMonth(since.getMonth() - 1);
  if (datePreset === "year") since.setFullYear(since.getFullYear() - 1);
  return {
    from: from.trim() || undefined,
    conversationId: conversationId || undefined,
    since: datePreset === "any" ? undefined : since.getTime(),
    hasAttachment: hasAttachment || undefined,
  };
}

function searchScore(value: string, query: string, base: number): number {
  const normalized = value.trim().toLocaleLowerCase();
  if (!normalized) return 0;
  if (normalized === query) return base;
  if (normalized.startsWith(query)) return base - 100;
  if (
    normalized
      .split(/[^\p{L}\p{N}]+/u)
      .some((word) => word.startsWith(query))
  ) {
    return base - 180;
  }
  return normalized.includes(query) ? base - 300 : 0;
}

function searchScopeLabel(scope: SearchScope): string {
  return searchScopes.find((option) => option.value === scope)?.label ?? "All";
}

function searchResultKindLabel(kind: GlobalSearchResultKind): string {
  if (kind === "person") return "Person";
  if (kind === "conversation") return "Conversation";
  if (kind === "message") return "Message";
  return "File";
}

function searchErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return "Search is temporarily unavailable.";
}

const searchTimestampFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
});

function formatSearchTimestamp(timestamp: number): string {
  return searchTimestampFormatter.format(new Date(timestamp));
}
