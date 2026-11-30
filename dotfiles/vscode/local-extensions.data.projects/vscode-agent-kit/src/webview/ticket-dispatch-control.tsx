import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import type {
  TicketDispatchRequest,
  TicketDispatchSettings,
  TicketDispatchViewState,
} from "./protocol";

const MIN_CONCURRENT_TICKETS = 1;
const MAX_CONCURRENT_TICKETS = 20;
const VIEWPORT_MARGIN_PX = 4;
const SETTINGS_GAP_PX = 4;

const START_LABEL = "Start Ticket Dispatch";
const STOP_LABEL = "Stop New Ticket Dispatch (Running Agents Continue)";
const LOADING_LABEL = "Checking Ticket Dispatch status…";
const UNAVAILABLE_LABEL = "Ticket Dispatch status unavailable. Open settings to retry.";

type ReadyState = Extract<TicketDispatchViewState, { state: "ready" }>;
type FolderFilters = Pick<TicketDispatchSettings, "include" | "exclude">;
type FolderMode = "all" | "include" | "exclude" | "combined";
type SelectionMode = "include" | "exclude";

const ALL_FOLDERS: FolderFilters = { include: [], exclude: [] };

function getFolderMode({ include, exclude }: FolderFilters): FolderMode {
  if (include.length > 0) return exclude.length > 0 ? "combined" : "include";
  return exclude.length > 0 ? "exclude" : "all";
}

function selectFolders(mode: SelectionMode, names: string[]): FolderFilters {
  return { ...ALL_FOLDERS, [mode]: names };
}

function ConcurrentTickets({
  max,
  isBusy,
  onCommit,
}: {
  max?: number;
  isBusy: boolean;
  onCommit: (max: number) => void;
}) {
  const id = useId();
  const rangeRef = useRef<HTMLInputElement>(null);
  const activePointer = useRef<number | null>(null);
  const submittedMax = useRef<number | null>(null);
  const [previewMax, setPreviewMax] = useState<number | null>(null);
  const displayedMax = max === undefined ? undefined : (previewMax ?? max);

  const commitMax = useCallback(
    (nextMax: number) => {
      if (max === undefined) return;
      if (nextMax === (submittedMax.current ?? max)) {
        setPreviewMax(submittedMax.current);
        return;
      }
      submittedMax.current = nextMax;
      setPreviewMax(nextMax);
      onCommit(nextMax);
    },
    [max, onCommit],
  );

  useLayoutEffect(() => {
    if (max === undefined) activePointer.current = null;
    if (isBusy) return;
    submittedMax.current = null;
    if (activePointer.current === null) setPreviewMax(null);
  }, [isBusy, max]);

  useLayoutEffect(() => {
    const range = rangeRef.current;
    if (range === null) return;
    function commitRange(this: HTMLInputElement): void {
      activePointer.current = null;
      commitMax(this.valueAsNumber);
    }
    range.addEventListener("change", commitRange);
    return () => range.removeEventListener("change", commitRange);
  }, [commitMax]);

  return (
    <div className="ticket-dispatch-field">
      <div className="ticket-dispatch-value-label">
        <label htmlFor={id}>Concurrent tickets</label>
        <span aria-hidden="true">{displayedMax ?? "—"}</span>
      </div>
      <input
        ref={rangeRef}
        className="ticket-dispatch-range"
        id={id}
        type="range"
        min={MIN_CONCURRENT_TICKETS}
        max={MAX_CONCURRENT_TICKETS}
        step={1}
        disabled={max === undefined}
        aria-valuetext={displayedMax === undefined ? "Unavailable" : String(displayedMax)}
        value={Math.min(displayedMax ?? MIN_CONCURRENT_TICKETS, MAX_CONCURRENT_TICKETS)}
        onChange={(event) => setPreviewMax(event.currentTarget.valueAsNumber)}
        onPointerDown={(event) => {
          if (event.isPrimary && event.button === 0) activePointer.current = event.pointerId;
        }}
        onPointerUp={(event) => {
          if (activePointer.current !== event.pointerId) return;
          activePointer.current = null;
          if (max !== undefined && (submittedMax.current ?? max) > MAX_CONCURRENT_TICKETS) {
            commitMax(event.currentTarget.valueAsNumber);
          }
        }}
        onPointerCancel={(event) => {
          if (activePointer.current !== event.pointerId) return;
          activePointer.current = null;
          setPreviewMax(submittedMax.current);
        }}
        onKeyDown={(event) => {
          if (
            event.key === "End" &&
            displayedMax !== undefined &&
            displayedMax > MAX_CONCURRENT_TICKETS
          ) {
            event.preventDefault();
            commitMax(MAX_CONCURRENT_TICKETS);
          }
        }}
      />
    </div>
  );
}

function FolderSettings({
  ready,
  onCommit,
}: {
  ready?: ReadyState;
  onCommit: (filters: FolderFilters) => void;
}) {
  const modeId = useId();
  const hintId = useId();
  const [waitingForSelection, setWaitingForSelection] = useState<SelectionMode | null>(null);
  const [submitted, setSubmitted] = useState<FolderFilters | null>(null);
  const include = ready?.settings.include;
  const exclude = ready?.settings.exclude;
  const isBusy = ready?.busy === true;
  const currentFilters = submitted ?? ready?.settings ?? ALL_FOLDERS;
  const mode = waitingForSelection ?? getFolderMode(currentFilters);
  const selectionMode = mode === "include" || mode === "exclude" ? mode : null;
  const selectedNames =
    waitingForSelection || selectionMode === null ? [] : currentFilters[selectionMode];
  const projects = new Map(ready?.projects.map(({ name, included }) => [name, included]));
  const projectNames = [
    ...new Set([...projects.keys(), ...(include ?? []), ...(exclude ?? []), ...selectedNames]),
  ];
  const isCombined = !!include?.length && !!exclude?.length;

  useLayoutEffect(() => {
    if (include === undefined || exclude === undefined) setWaitingForSelection(null);
    if (!isBusy) setSubmitted(null);
  }, [include, exclude, isBusy]);

  function commitFilters(filters: FolderFilters): void {
    if (!ready) return;
    const sameInclude =
      filters.include.length === currentFilters.include.length &&
      filters.include.every((name) => currentFilters.include.includes(name));
    const sameExclude =
      filters.exclude.length === currentFilters.exclude.length &&
      filters.exclude.every((name) => currentFilters.exclude.includes(name));
    if (sameInclude && sameExclude) return;
    setSubmitted(filters);
    onCommit(filters);
  }

  function changeMode(nextMode: string): void {
    if (nextMode === "all") {
      setWaitingForSelection(null);
      commitFilters(ALL_FOLDERS);
    } else if (nextMode === "include" || nextMode === "exclude") {
      const names = currentFilters[nextMode];
      setWaitingForSelection(names.length === 0 ? nextMode : null);
      if (names.length > 0) commitFilters(selectFolders(nextMode, names));
    }
  }

  function changeProject(mode: SelectionMode, name: string, isChecked: boolean): void {
    const names = isChecked
      ? [...selectedNames, name]
      : selectedNames.filter((selected) => selected !== name);
    setWaitingForSelection(names.length === 0 ? mode : null);
    if (names.length !== 0 || mode === "exclude") commitFilters(selectFolders(mode, names));
  }

  return (
    <div className="ticket-dispatch-folders">
      <label htmlFor={modeId}>Folders</label>
      <select
        id={modeId}
        disabled={!ready}
        aria-describedby={waitingForSelection ? hintId : undefined}
        value={ready ? mode : ""}
        onChange={(event) => changeMode(event.currentTarget.value)}
      >
        {!ready && <option value="">Unavailable</option>}
        {mode === "combined" && (
          <option value="combined" disabled>
            Include and exclude (set by CLI)
          </option>
        )}
        <option value="all">All folders</option>
        <option value="include">Selected folders only</option>
        <option value="exclude">Exclude selected folders</option>
      </select>
      {ready && waitingForSelection && (
        <p className="ticket-dispatch-note" id={hintId} role="status">
          Select a folder to apply this mode.
        </p>
      )}
      {ready && projectNames.length > 0 && (
        <ul className="ticket-dispatch-projects" aria-label="Folders" tabIndex={0}>
          {projectNames.map((name, index) => {
            const included = projects.get(name);
            const labels = [
              isCombined && include.includes(name) ? "Include rule" : null,
              isCombined && exclude.includes(name) ? "Exclude rule" : null,
              !projects.has(name) ? "Not in folder list" : null,
              ready.running && included === true ? "Included" : null,
              ready.running && included === false ? "Excluded" : null,
              ready.running && included === null ? "Scope unavailable" : null,
            ].filter(Boolean);
            const nameId = `${modeId}-project-${index}`;
            const detailsId = labels.length > 0 ? `${nameId}-details` : undefined;
            const details = (
              <span className="ticket-dispatch-project-text">
                <span id={nameId}>{name}</span>
                {detailsId && <small id={detailsId}>{labels.join(" · ")}</small>}
              </span>
            );
            return (
              <li key={name}>
                {selectionMode === null ? (
                  <div className="ticket-dispatch-project">{details}</div>
                ) : (
                  <label className="ticket-dispatch-project">
                    <input
                      type="checkbox"
                      aria-labelledby={nameId}
                      aria-describedby={detailsId}
                      checked={selectedNames.includes(name)}
                      onChange={(event) =>
                        changeProject(selectionMode, name, event.currentTarget.checked)
                      }
                    />
                    {details}
                  </label>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {ready && projectNames.length === 0 && (
        <p className="ticket-dispatch-note">No folders found.</p>
      )}
    </div>
  );
}

function DispatchSettings({
  id,
  anchorRef,
  state,
  onClose,
  onRequest,
}: {
  id: string;
  anchorRef: RefObject<HTMLButtonElement | null>;
  state: TicketDispatchViewState;
  onClose: () => void;
  onRequest: (request: TicketDispatchRequest) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const ready = state.state === "ready" ? state : undefined;
  const commitMax = useCallback(
    (max: number) => onRequest({ type: "configureTicketDispatch", change: { max } }),
    [onRequest],
  );

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const anchor = anchorRef.current;
    if (dialog === null || anchor === null) return;

    function positionDialog(): void {
      if (dialog === null || anchor === null) return;
      const anchorRect = anchor.getBoundingClientRect();
      const { width, height } = dialog.getBoundingClientRect();
      const viewportHeight = document.documentElement.clientHeight;
      const rightLimit = document.documentElement.clientWidth - width - VIEWPORT_MARGIN_PX;
      const bottomLimit = viewportHeight - height - VIEWPORT_MARGIN_PX;
      const belowAnchor = anchorRect.bottom + SETTINGS_GAP_PX;
      const aboveAnchor = anchorRect.top - SETTINGS_GAP_PX - height;
      const top =
        belowAnchor <= bottomLimit || aboveAnchor < VIEWPORT_MARGIN_PX ? belowAnchor : aboveAnchor;
      dialog.style.left = `${Math.max(VIEWPORT_MARGIN_PX, Math.min(anchorRect.right - width, rightLimit))}px`;
      dialog.style.top = `${Math.max(VIEWPORT_MARGIN_PX, Math.min(top, bottomLimit))}px`;
    }

    positionDialog();
    dialog.focus({ preventScroll: true });
    const resizeObserver = new ResizeObserver(positionDialog);
    resizeObserver.observe(dialog);
    window.addEventListener("resize", positionDialog);
    return () => {
      resizeObserver.disconnect();
      window.removeEventListener("resize", positionDialog);
    };
  }, [anchorRef]);

  useLayoutEffect(() => {
    if (state.state === "ready") return;
    const dialog = dialogRef.current;
    const activeElement = document.activeElement;
    if (activeElement === document.body || dialog?.contains(activeElement)) {
      dialog?.focus({ preventScroll: true });
    }
  }, [state.state]);

  useEffect(() => {
    function closeOutside(event: Event): void {
      if (!(event.target instanceof Node)) return;
      if (dialogRef.current?.contains(event.target) || anchorRef.current?.contains(event.target))
        return;
      onClose();
    }

    function closeOnEscape(event: KeyboardEvent): void {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      anchorRef.current?.focus({ preventScroll: true });
    }

    window.addEventListener("pointerdown", closeOutside, true);
    window.addEventListener("scroll", closeOutside, true);
    document.addEventListener("keydown", closeOnEscape, true);
    return () => {
      window.removeEventListener("pointerdown", closeOutside, true);
      window.removeEventListener("scroll", closeOutside, true);
      document.removeEventListener("keydown", closeOnEscape, true);
    };
  }, [anchorRef, onClose]);

  return (
    <div
      ref={dialogRef}
      id={id}
      className="workspace-menu ticket-dispatch-settings"
      role="dialog"
      aria-label="Ticket Dispatch settings"
      data-testid="ticket-dispatch-settings"
      tabIndex={-1}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) onClose();
      }}
    >
      {state.state !== "ready" && (
        <p className="ticket-dispatch-note" role="status">
          {state.state === "loading"
            ? LOADING_LABEL
            : "Could not read settings. Reopen settings to retry."}
        </p>
      )}
      <ConcurrentTickets
        max={ready?.settings.max}
        isBusy={ready?.busy === true}
        onCommit={commitMax}
      />
      <FolderSettings
        ready={ready}
        onCommit={(change) => onRequest({ type: "configureTicketDispatch", change })}
      />
    </div>
  );
}

export function TicketDispatchControl({
  state,
  onRequest,
}: {
  state: TicketDispatchViewState;
  onRequest: (request: TicketDispatchRequest) => void;
}) {
  const settingsId = useId();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [isOpen, setIsOpen] = useState(false);
  const isBusy = state.state === "loading" || (state.state === "ready" && state.busy === true);
  const isRunning = state.state === "ready" && state.running;
  const canToggle = state.state === "ready" && !isBusy;
  const label =
    state.state === "unknown"
      ? UNAVAILABLE_LABEL
      : isBusy
        ? state.state === "loading"
          ? LOADING_LABEL
          : "Updating Ticket Dispatch…"
        : isRunning
          ? STOP_LABEL
          : START_LABEL;
  const closeSettings = useCallback(() => setIsOpen(false), []);

  function openSettings(): void {
    setIsOpen(true);
    onRequest({ type: "refreshTicketDispatch" });
  }

  return (
    <>
      <button
        ref={anchorRef}
        className="ticket-dispatch-trigger"
        type="button"
        title={label}
        aria-label={label}
        aria-description="Open settings with the context menu."
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={isOpen ? settingsId : undefined}
        aria-keyshortcuts="Shift+F10 ContextMenu"
        aria-disabled={canToggle ? undefined : true}
        aria-busy={isBusy || undefined}
        data-unknown={state.state === "unknown" || undefined}
        data-running={isRunning || undefined}
        onClick={() => {
          if (!canToggle) return;
          closeSettings();
          onRequest({ type: "toggleTicketDispatch", running: !isRunning });
        }}
        onMouseDown={(event) => {
          if (isOpen && event.button === 2) event.preventDefault();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (isOpen) {
            closeSettings();
            event.currentTarget.focus({ preventScroll: true });
            return;
          }
          openSettings();
        }}
        onKeyDown={(event) => {
          if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
          event.preventDefault();
          event.stopPropagation();
          openSettings();
        }}
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          focusable="false"
        >
          <path
            d={
              isBusy
                ? "M21 12a9 9 0 1 1-6.219-8.56"
                : isRunning
                  ? "M9 4v16M15 4v16"
                  : "m8 4 12 8-12 8Z"
            }
          />
        </svg>
      </button>
      {isOpen && (
        <DispatchSettings
          id={settingsId}
          anchorRef={anchorRef}
          state={state}
          onClose={closeSettings}
          onRequest={onRequest}
        />
      )}
    </>
  );
}
