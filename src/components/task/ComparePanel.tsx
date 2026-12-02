// "How does this task read next to another branch" — the Compare mode of the
// right panel's Git tab (issue #208).
//
// The Changes view only ever shows the working tree, so the moment an agent
// commits, its work vanishes from the panel; the Graph section (issue #199)
// shows the commits but never their combined effect. When an agent eats the
// elephant in six commits, neither answers the question you actually have,
// which is "what does all of it add up to". Compare is that answer: ONE list
// of every path that differs between a ref and the working tree, committed and
// uncommitted alike. One list means it does not split committed work from
// uncommitted into separate sections; it is NOT flat. It renders through the
// Changes view's own `flattenRows` in whichever of tree / list / combined is
// stored, so both file lists in this panel group and order identically.
//
// Deliberately a GENERIC ref-to-ref compare, not a PR view. Any local or
// remote-tracking ref in the repo can be the base; the task's own
// `base_branch` is only what the picker opens on. Comparing a spike against a
// sibling feature branch is the same code path.
//
// The panel owns only what is specific to comparing:
//   1. Compare bar   — `<base> → <branch>`, the base being the picker.
//   2. Summary strip — file count, diffstat, viewed progress.
//   3. File rows     — virtualized; click opens a `base:<sha>` diff.
// The repo pills, the filter box and the view-mode menu belong to GitPanel and
// arrive as props, so switching between Changes and Compare does not reset
// what you typed or which repo you were looking at.
//
// Unlike a diff read out of the graph, the right side here is the LIVE file,
// so the review affordances stay switched on: viewed marks anchor to a real
// worktree fingerprint and an inline comment lands on the version about to be
// edited. That is what makes this the surface for reviewing a whole feature.
//
// Review mode: while the reviews store `shown`s one of the task's
// agent-presented reviews, the panel lists its latest iteration's `base..head`
// range instead (docs/ui.md "Agent-presented reviews"). The bar names the
// review, rows open `review:<id>` diffs and carry thread counts, and nothing
// is fingerprinted, so there are no viewed marks. The branch compare's state
// survives untouched underneath for "Back to branch compare". A review with
// two or more iterations adds a From/To bar: which iteration to show, from its base
// or from an earlier iteration's change (replayed onto its base, Rust side).

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ChevronRight, ChevronDown, Check, Eye, Loader2, GitCompare as GitCompareIcon,
  ArrowRight, MessageSquare, AlertTriangle, FileText, Trash2,
} from "lucide-react";
import type { GitCompare, GitFile, Review, ReviewThread, Task } from "@/lib/types";
import { taskGitCompare, taskReviewRange, taskGitRefs, reviewDelete } from "@/lib/ipc";
import { dropReview } from "@/lib/reviewsCli";
import { effectiveView, pickTo, reviewScope, threadAnchor } from "@/lib/reviewScope";
import { useApp } from "@/store/app";
import { useUI } from "@/store/ui";
import { useReviews, useReview, useTaskReviewIds } from "@/store/reviews";
import { useFileViewed, useIsViewed } from "@/store/fileViewed";
import { useReviewComments } from "@/store/reviewComments";
import { cn } from "@/lib/utils";
import { Tip } from "@/components/ui/Tooltip";
import {
  DropdownRoot, DropdownTrigger, DropdownMenu, DropdownItem, DropdownSeparator, DropdownLabel,
} from "@/components/ui/Dropdown";
import {
  ContextMenuRoot, ContextMenuTrigger, ContextMenuContent, ContextMenuItem, ContextMenuSeparator,
} from "@/components/ui/ContextMenu";
import { CopyPathItems } from "./CopyPathItems";
import { fileIconUrl, folderIconUrl } from "@/lib/explorer/iconResolver";
import { flattenRows, TestsSectionRow, type FlatRow, type ViewMode } from "./GitPanel";
import { SC, COL, INK, LBL } from "@/lib/gitStatus";
import { kbd } from "@/lib/platform";
import { i18n } from "@/lib/i18n";

/** Whether the compare runs from the merge base. Global rather than per task:
 *  it expresses how someone reads a diff, not anything about one branch. */
const LS_MERGE_BASE = "gitCompareMergeBase";
const LS_THREADS_OPEN = "compareThreadsOpen";
const ROW_H = 26;

function persist(key: string, val: string) { try { localStorage.setItem(key, val); } catch {} }

function readMergeBase(): boolean {
  // Defaults ON — see the three-dot reasoning on the Rust side.
  try { return localStorage.getItem(LS_MERGE_BASE) !== "0"; } catch { return true; }
}

/** taskId → the ref that task was last compared against. Compare is a mode of
 *  the Git tab, so flipping back to Changes UNMOUNTS this panel; without
 *  somewhere outside the component to keep it, a deliberately chosen base
 *  would silently snap back to the task default on every round trip. In memory
 *  rather than localStorage on purpose: it is worth surviving a mode switch,
 *  not worth accumulating a key per task forever. */
const lastBase = new Map<string, string>();

/** `+12 −3`, or nothing at all when git couldn't count (a binary file). Zero
 *  is a real answer and still renders, so a pure rename doesn't look broken. */
function Churn({ added, removed }: { added?: number; removed?: number }) {
  if (added === undefined && removed === undefined) return null;
  return (
    <span className="flex shrink-0 items-center gap-1 tabular-nums text-[10.5px]">
      {added !== undefined && <span className="text-[var(--color-ok)]">+{added}</span>}
      {removed !== undefined && <span className="text-[var(--color-err)]">−{removed}</span>}
    </span>
  );
}

export function ComparePanel({ task, repoDir, search, viewMode, testsLast, reloadToken, onOpenDiff, onOpenFile }: {
  task: Task;
  /** Which repo of a multi-repo task to compare. Owned by GitPanel's pills so
   *  the two views cannot disagree about which repo you are looking at. */
  repoDir: string;
  /** GitPanel's filter box, shared with the Changes view for the same reason. */
  search: string;
  /** GitPanel's stored view mode. Shared so a folder sits in the same place in
   *  both lists; two file lists in one panel that disagreed would read as a bug. */
  viewMode: ViewMode;
  /** GitPanel's "Sort tests last" toggle, shared for the same reason. */
  testsLast: boolean;
  /** Bumped by the panel header's refresh, an agent settling, and the git
   *  tick a commit fires — the same signals the Changes view rides. */
  reloadToken: number;
  /** Open a diff for one file, sides = the compare base → the working tree. */
  onOpenDiff: (path: string, baseSha: string, title: string) => void;
  /** Opens the whole file (an editor tab) instead of its diff. Takes a
   *  task-relative path, like the Commit tab's opener. */
  onOpenFile: (path: string) => void;
}) {
  // No non-git check here on purpose. `Project.non_git` describes the HOST
  // folder, and a multi-repo project's host is routinely a plain folder full
  // of real git repos, so asking it "is this a git repository" answered for
  // the wrong thing and told someone looking at a selected member repo that
  // it was not one. GitPanel only mounts this once it has resolved a repo,
  // and `repoDir` names which, so the question is already settled upstream.
  // The picker opens on whatever this task was last compared against, falling
  // back to its own base ("origin/main" for a normal worktree task), which is
  // the comparison people want ~every time. Only a default: any ref below can
  // replace it.
  const { t } = useTranslation("panels");
  const [base, setBaseState] = useState(() => lastBase.get(task.id) ?? task.base_branch ?? "");
  const setBase = useCallback((ref: string) => {
    lastBase.set(task.id, ref);
    setBaseState(ref);
  }, [task.id]);
  const [mergeBase, setMergeBase] = useState<boolean>(() => readMergeBase());
  const [refs, setRefs] = useState<{ local: string[]; remote: string[] } | null>(null);
  const [cmp, setCmp] = useState<GitCompare | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const shownId = useReviews(s => s.shown[task.id] ?? null);
  const review = useReview(task.id, shownId);
  const reviewIds = useTaskReviewIds(task.id);
  const pick = useReviews(s => review ? s.view[`${task.id}/${review.id}`] : undefined);
  const rv = useMemo(() => review ? effectiveView(review, pick) : null, [review, pick]);
  const viewFrom = rv?.from ?? null;
  const viewTo = rv?.to ?? null;
  const reviewKey = review ? `${task.id}/${review.id}/${review.iterations.length}/${viewFrom ?? ""}/${viewTo ?? ""}` : null;
  /** The shown review's file list, keyed by task/review/iteration/view. An iteration's
   *  range never changes, so it is read on a view change and never on reloadToken.
   *  `k` and `n` are the iterations it was read for: kept rows keep their own labels
   *  while the picker already names the next view. */
  const [range, setRange] = useState<{
    key: string; k: number | null; n: number;
    cmp: GitCompare | null; err: string | null; fallback: boolean; upstream: ReadonlySet<string>;
  } | null>(null);

  const toggleMergeBase = () => setMergeBase(v => { const n = !v; persist(LS_MERGE_BASE, n ? "1" : "0"); return n; });

  // A different task is a different branch: fall back to ITS remembered ref,
  // then to ITS base, rather than keeping one that may not even exist in the
  // new repo. setBaseState (not setBase) so merely switching tasks doesn't
  // rewrite the remembered choice with a default.
  useEffect(() => {
    setBaseState(lastBase.get(task.id) ?? task.base_branch ?? "");
    setSelected(null);
    setRefs(null);
  }, [task.id, task.base_branch]);

  // Switching repo in a multi-repo task re-reads that repo's refs, and the
  // previous selection points at a file in a repo we are no longer showing.
  useEffect(() => { setSelected(null); setRefs(null); }, [repoDir]);

  useEffect(() => {
    if (reviewKey) return;
    if (!base) { setLoading(false); return; }
    let alive = true;
    setLoading(true);
    taskGitCompare(task.id, repoDir, base, mergeBase)
      .then(r => { if (alive) { setCmp(r); setErr(null); } })
      .catch(e => { if (alive) { setErr(String(e)); setCmp(null); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [task.id, repoDir, base, mergeBase, reloadToken, reviewKey]);

  useEffect(() => {
    setSelected(null);
    if (!review || !reviewKey || (range?.key === reviewKey && !range.err)) return;
    let alive = true;
    const iterations = { key: reviewKey, k: viewFrom, n: viewTo ?? review.iterations.length };
    taskReviewRange(task.id, review.id, viewFrom, viewTo)
      .then(r => {
        if (alive) setRange({ ...iterations, cmp: r.compare, err: null, fallback: r.mode === "fallback", upstream: new Set(r.upstream) });
      })
      .catch(e => { if (alive) setRange({ ...iterations, cmp: null, err: String(e), fallback: false, upstream: new Set() }); });
    return () => { alive = false; };
    // A new seq in the same iteration is a new comment, not a new range.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewKey]);

  // Another view of the same review keeps its rows up until the new ones
  // arrive, so a From or To click does not blank the list for a frame.
  const shownRange = review && range?.key.startsWith(`${task.id}/${review.id}/`) ? range : null;
  const view = review
    ? { cmp: shownRange?.cmp ?? null, err: shownRange?.err ?? null, loading: !shownRange }
    : { cmp, err, loading };
  // Rows prefix with the review's own repo, whatever GitPanel's pill says.
  const dir = review ? review.dir_name : repoDir;
  const threadCounts = useMemo(() => {
    if (!review) return null;
    const m = new Map<string, number>();
    // The threads drawn in each file's diff (threadsInView): on the latest
    // iteration the live ones, on an older one those opened on it, where opened.
    for (const th of review.threads) {
      if (th.resolved || (viewTo == null ? th.outdated : th.iteration !== viewTo)) continue;
      const file = viewTo == null ? th.file : threadAnchor(th).file;
      m.set(file, (m.get(file) ?? 0) + 1);
    }
    return m;
  }, [review, viewTo]);

  /** Refs are only needed once the picker opens, and re-reading them on every
   *  compare would be a process per keystroke of the filter. */
  const loadRefs = useCallback(() => {
    if (refs) return;
    // `task_git_refs` is the graph's ref list: heads, remote-tracking refs and
    // tags, each tagged with its kind. Split it back into the two groups the
    // picker shows. Tags ride with the remote group rather than getting a
    // third section: comparing against one is legitimate and rare.
    taskGitRefs(task.id, repoDir)
      .then(rs => setRefs({
        local: rs.filter(r => r.kind === "branch").map(r => r.name),
        remote: rs.filter(r => r.kind !== "branch").map(r => r.name),
      }))
      .catch(() => setRefs({ local: [], remote: [] }));
  }, [refs, task.id, repoDir]);

  const files = useMemo(() => {
    const q = search.trim().toLowerCase();
    const all = view.cmp?.files ?? [];
    return q ? all.filter(f => f.path.toLowerCase().includes(q)) : all;
  }, [view.cmp, search]);

  const rows = useMemo(
    () => flattenRows(files, viewMode, collapsed, "compare", testsLast),
    [files, viewMode, collapsed, testsLast],
  );

  // Viewed progress over the FILTERED list, so the fraction always describes
  // the rows on screen. A file counts only while its stashed fingerprint still
  // matches the live one (an agent edit moves fp and clears the mark).
  const viewedMap = useFileViewed(s => s.byTask[task.id]);
  const viewedCount = useMemo(() => {
    const pfx = repoDir ? `${repoDir}/` : "";
    return files.reduce((n, f) => n + (f.fp !== "" && viewedMap?.[pfx + f.path] === f.fp ? 1 : 0), 0);
  }, [files, viewedMap, repoDir]);

  // Diffstat over the filtered rows for the same reason.
  const { added, removed } = useMemo(() => files.reduce(
    (acc, f) => ({ added: acc.added + (f.added ?? 0), removed: acc.removed + (f.removed ?? 0) }),
    { added: 0, removed: 0 },
  ), [files]);

  const openReviewDiff = useCallback((review: Review, path: string, from: number | null, to: number | null, revealThread?: string) => {
    useApp.getState().openPreviewTab(task.id, {
      type: "diff", path: dir ? `${dir}/${path}` : path, scope: reviewScope(review, from, to),
      title: `Δ ${path.split("/").pop()} · ${review.id}`, revealThread,
    });
  }, [dir, task.id]);

  const openFile = useCallback((path: string) => {
    if (!view.cmp) return;
    setSelected(path);
    if (review) openReviewDiff(review, path, viewFrom, viewTo);
    else onOpenDiff(dir ? `${dir}/${path}` : path, view.cmp.base_sha, `Δ ${path.split("/").pop()}`);
  }, [view.cmp, dir, review, viewFrom, viewTo, openReviewDiff, onOpenDiff]);

  // An outdated thread's lines are gone from the latest head: it opens on the
  // iteration it was made on, where they still are. A live thread is on the latest
  // iteration, so it keeps the picked From only while the view shows that iteration.
  const openThread = useCallback((th: ReviewThread) => {
    if (!review) return;
    const file = th.outdated ? threadAnchor(th).file : th.file;
    setSelected(file);
    if (th.outdated) openReviewDiff(review, file, null, th.iteration, th.id);
    else openReviewDiff(review, file, viewTo == null ? viewFrom : null, null, th.id);
  }, [review, viewFrom, viewTo, openReviewDiff]);

  // The other reading of the same row: the file itself, not the comparison.
  // Selection moves either way, so the list keeps your place when you switch.
  const openWholeFile = useCallback((path: string) => {
    setSelected(path);
    onOpenFile(dir ? `${dir}/${path}` : path);
  }, [dir, onOpenFile]);

  // ── virtual scroll (same fixed-height slice the Commit tab's list uses) ──
  const containerRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [containerH, setContainerH] = useState(400);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setContainerH(el.clientHeight));
    ro.observe(el);
    setContainerH(el.clientHeight);
    return () => ro.disconnect();
  }, []);
  const OVERSCAN = 5;
  const startIdx = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const endIdx = Math.min(rows.length - 1, Math.ceil((scrollTop + containerH) / ROW_H) + OVERSCAN);

  const branchLabel = cmp?.branch || task.branch || t("compare.workingTree");

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="compare-panel" data-review={review?.id ?? ""} data-range-key={shownRange?.key ?? ""}>
      {/* 1. Compare bar. Reads left-to-right as the diff does: the base on the
          left is the side being compared FROM, this branch on the right is the
          side being compared TO. Without naming both, a file marked "D" is
          ambiguous (deleted by whom?), which is the single most confusing
          thing a compare view can leave unsaid. */}
      {/* WRAPS rather than truncates. Two long names is the normal case, not
          the edge one, and on one row flexbox splits the deficit in proportion
          to how long each name already is, so a 30-character branch drove the
          picker opposite it down to "d…". A second row costs 26px in a panel
          that only shows it when it is needed; a ref you cannot read costs the
          whole bar its point. `min-h-8` + `py-1` keeps the one-row case the
          same 32px it was. */}
      {review ? (<>
        <ReviewBar task={task} review={review} reviewIds={reviewIds} />
        {review.iterations.length >= 2 && (
          <ReviewIterationsBar
            review={review} from={viewFrom} to={viewTo}
            onPick={(from, to) => useReviews.getState().setView(task.id, review.id, from, to, review.iterations.length)}
          />
        )}
      </>) : (
      <div className="flex min-h-8 shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 border-b border-[var(--color-border-soft)] px-2 py-1 text-[11.5px]">
        <GitCompareIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-fg-faint)]" />
        <DropdownRoot onOpenChange={o => { if (o) loadRefs(); }}>
          <DropdownTrigger asChild>
            <button
              data-testid="compare-base"
              data-base={base}
              title={t("compare.comparingAgainst", { base: base || t("compare.nothingYet") })}
              // Sized to the ref it holds, not to a share of the row: a
              // `max-w-[55%]` truncated "feature/new-claude-w…" while the
              // three characters of "main" opposite it sat in open space.
              // It still shrinks (min-w-0) if the picker ALONE outgrows the
              // row; two names that do not fit together take a row each
              // instead, which is what the bar's flex-wrap is for.
              className="flex h-6 min-w-0 shrink items-center gap-1 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-1.5 transition-colors hover:border-[var(--color-accent-soft)]"
            >
              <span className="truncate font-mono text-[var(--color-fg)]">{base || t("compare.pickBranch")}</span>
              <ChevronDown className="h-3 w-3 shrink-0 text-[var(--color-fg-faint)]" />
            </button>
          </DropdownTrigger>
          <DropdownMenu align="start">
            <DropdownLabel>{t("compare.compareAgainst")}</DropdownLabel>
            {!refs ? (
              <div className="flex items-center gap-2 px-2 py-1.5 text-[12px] text-[var(--color-fg-faint)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t("compare.readingBranches")}
              </div>
            ) : refs.local.length + refs.remote.length === 0 ? (
              <div className="px-2 py-1.5 text-[12px] text-[var(--color-fg-faint)]">{t("compare.noBranches")}</div>
            ) : (
              <>
                {refs.local.map(b => <RefItem key={`l:${b}`} label={b} active={b === base} onSelect={() => setBase(b)} />)}
                {refs.remote.length > 0 && refs.local.length > 0 && <DropdownSeparator />}
                {refs.remote.map(b => <RefItem key={`r:${b}`} label={b} active={b === base} onSelect={() => setBase(b)} />)}
              </>
            )}
            <DropdownSeparator />
            {/* The one real semantic choice this view has, so it lives with
                the ref rather than in a settings pane. */}
            <DropdownItem onSelect={toggleMergeBase} className="items-start">
              <Check className={cn("mt-0.5 h-3.5 w-3.5 shrink-0", !mergeBase && "opacity-0")} />
              <span className="flex flex-col gap-0.5">
                <span className="text-[12px]">{t("compare.fromCommonAncestor")}</span>
                <span className="max-w-[220px] text-[11px] leading-snug text-[var(--color-fg-faint)]">
                  {t("compare.commonAncestorHint")}
                </span>
              </span>
            </DropdownItem>
            {reviewIds.length > 0 && (<>
              <DropdownSeparator />
              <DropdownLabel>{t("compare.review.reviews")}</DropdownLabel>
              {reviewIds.map(id => (
                <ReviewItem key={id} taskId={task.id} id={id} active={false}
                  onSelect={() => useReviews.getState().setShown(task.id, id)} />
              ))}
            </>)}
          </DropdownMenu>
        </DropdownRoot>
        <ArrowRight className="h-3 w-3 shrink-0 text-[var(--color-fg-faint)]" />
        <span
          // The item that carries the wrap: it is the reliably long one, so
          // when the two names do not fit together it is the one that takes
          // the second row, WHOLE. min-w-0 still lets it truncate, but only
          // once one name alone is wider than the panel.
          className="min-w-0 shrink truncate font-mono text-[var(--color-fg-dim)]"
          data-testid="compare-target"
          title={t("compare.targetTip", { branch: branchLabel })}
        >
          {branchLabel}
        </span>
        {!mergeBase && (
          <Tip content={t("compare.directTip")} side="left">
            <span className="ml-auto shrink-0 rounded bg-[var(--color-bg-3)] px-1 text-[10px] text-[var(--color-fg-faint)]">{t("compare.direct")}</span>
          </Tip>
        )}
      </div>
      )}
      {review && review.threads.length > 0 && <ThreadList review={review} onOpen={openThread} />}

      {/* 2. Summary strip. The whole reason someone opens this tab is to judge
          size and impact before reading a single file, so the count and the
          diffstat come before the list, not buried in it. */}
      {view.cmp && !view.err && (
        <div
          data-testid="compare-summary"
          data-files={files.length}
          className="flex h-7 shrink-0 items-center gap-2 border-b border-[var(--color-border-soft)] bg-[var(--color-bg-1)] px-2.5 text-[11.5px] text-[var(--color-fg-dim)]"
        >
          <span className="shrink-0 tabular-nums">
            {files.length === 1 ? t("shared.fileOne") : t("shared.fileMany", { count: files.length })}
          </span>
          <Churn added={added} removed={removed} />
          {viewedCount > 0 && (
            <span className="ml-auto flex shrink-0 items-center gap-1 rounded-full bg-[var(--color-bg-3)] px-1.5 py-px text-[10px] font-medium">
              <Eye className="h-2.5 w-2.5" />
              <span className="tabular-nums">{viewedCount}/{files.length}</span>
            </span>
          )}
        </div>
      )}

      {!review && cmp?.no_merge_base && (
        <Note>
          <AlertTriangle className="h-3 w-3 shrink-0" />
          {t("compare.noMergeBase", { base })}
        </Note>
      )}
      {shownRange?.fallback && (
        <Note testId="compare-review-fallback">
          <AlertTriangle className="h-3 w-3 shrink-0" />
          {t("compare.review.fallback", { k: shownRange.k, n: shownRange.n })}
        </Note>
      )}
      {view.cmp?.truncated && <Note>{t("compare.truncated")}</Note>}

      {/* 5. Rows. */}
      <div
        ref={containerRef}
        className="min-h-0 flex-1 overflow-auto py-0.5"
        onScroll={e => setScrollTop(e.currentTarget.scrollTop)}
      >
        {view.err && <Empty tone="err">{view.err}</Empty>}
        {!review && !err && !base && (
          <Empty>{t("compare.noBase")}</Empty>
        )}
        {!view.err && (review || base) && view.loading && !view.cmp && (
          <div className="flex items-center gap-2 px-3 py-3 text-[12px] text-[var(--color-fg-faint)]">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t("compare.comparing")}
          </div>
        )}
        {!view.err && view.cmp && files.length === 0 && (
          <Empty>
            {search.trim()
              ? t("compare.noMatch")
              : review ? t("compare.review.empty") : t("compare.nothingDiffers", { base: view.cmp.base })}
          </Empty>
        )}

        {startIdx > 0 && <div style={{ height: startIdx * ROW_H }} aria-hidden />}
        {rows.slice(startIdx, endIdx + 1).map(row => (
          <Row
            key={row.key}
            row={row}
            taskId={task.id}
            root={task.path}
            repoDir={dir}
            threads={threadCounts && row.kind === "file" ? threadCounts.get(row.file.path) ?? 0 : undefined}
            upstream={row.kind === "file" && !!shownRange?.upstream.has(row.file.path)
              ? { k: shownRange.k ?? 0, n: shownRange.n } : undefined}
            selected={row.kind === "file" && selected === row.file.path}
            onOpen={openFile}
            onOpenWholeFile={openWholeFile}
            setCollapsed={setCollapsed}
          />
        ))}
        {rows.length - 1 > endIdx && <div style={{ height: (rows.length - 1 - endIdx) * ROW_H }} aria-hidden />}
      </div>
    </div>
  );
}

function Empty({ children, tone }: { children: React.ReactNode; tone?: "err" }) {
  return (
    <div className={cn(
      "px-3 py-3 text-[12px]",
      tone === "err" ? "text-[var(--color-err)]" : "text-[var(--color-fg-faint)]",
    )}>
      {children}
    </div>
  );
}

function Note({ children, testId }: { children: React.ReactNode; testId?: string }) {
  return (
    <div data-testid={testId} className="flex shrink-0 items-center gap-1.5 border-b border-[var(--color-border-soft)] bg-[var(--color-bg-2)] px-2.5 py-1 text-[11px] text-[var(--color-fg-faint)]">
      {children}
    </div>
  );
}

const reviewLabel = (r: Review) =>
  r.title || i18n.t("panels:compare.review.untitled", { id: r.id });

/** Deletes `review` after a confirm, since there is no undo. */
async function confirmDeleteReview(taskId: string, review: Review) {
  const ui = useUI.getState();
  const ok = await ui.askConfirm({
    title: i18n.t("panels:compare.review.deleteTitle", { name: reviewLabel(review) }),
    message: i18n.t("panels:compare.review.deleteMessage"),
    confirmLabel: i18n.t("panels:compare.review.deleteConfirm"),
    destructive: true,
    checkbox: undefined,
  });
  if (!ok) return;
  try {
    await reviewDelete(taskId, review.id);
    dropReview(taskId, review.id);
  } catch (e) {
    ui.pushToast(i18n.t("panels:compare.review.deleteFailed", { error: String(e) }), "error");
  }
}

/** Review mode's bar: which review, its range, and whose it is. The picker
 *  switches between the task's reviews and back to branch compare. */
function ReviewBar({ task, review, reviewIds }: { task: Task; review: Review; reviewIds: readonly string[] }) {
  const { t } = useTranslation("panels");
  return (
    <div className="flex min-h-8 shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 border-b border-[var(--color-border-soft)] px-2 py-1 text-[11.5px]">
      <MessageSquare className="h-3.5 w-3.5 shrink-0 text-[var(--color-fg-faint)]" />
      <DropdownRoot>
        <DropdownTrigger asChild>
          <button
            data-testid="compare-review"
            data-review={review.id}
            title={t("compare.review.pickTip")}
            className="flex h-6 min-w-0 shrink items-center gap-1 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-1.5 transition-colors hover:border-[var(--color-accent-soft)]"
          >
            <span className="truncate text-[var(--color-fg)]">{reviewLabel(review)}</span>
            <ChevronDown className="h-3 w-3 shrink-0 text-[var(--color-fg-faint)]" />
          </button>
        </DropdownTrigger>
        <DropdownMenu align="start">
          <DropdownLabel>{t("compare.review.reviews")}</DropdownLabel>
          {reviewIds.map(id => (
            <ReviewItem key={id} taskId={task.id} id={id} active={id === review.id}
              onSelect={() => useReviews.getState().setShown(task.id, id)} />
          ))}
          <DropdownSeparator />
          <DropdownItem data-testid="compare-review-exit" onSelect={() => useReviews.getState().setShown(task.id, null)}>
            <GitCompareIcon className="h-3.5 w-3.5 shrink-0" />
            <span className="text-[12px]">{t("compare.review.back")}</span>
          </DropdownItem>
        </DropdownMenu>
      </DropdownRoot>
      <span className="flex min-w-0 shrink items-center gap-1 font-mono text-[var(--color-fg-dim)]" data-testid="compare-review-range">
        <span className="truncate" title={review.base.slice(0, 7)}>{review.base_ref}</span>
        <ArrowRight className="h-3 w-3 shrink-0 text-[var(--color-fg-faint)]" />
        <span className="truncate" title={review.head.slice(0, 7)}>{review.head_ref}</span>
      </span>
      {review.iterations.length >= 2 && (
        <span data-testid="compare-review-iteration" className="shrink-0 rounded bg-[var(--color-bg-3)] px-1.5 text-[10.5px] text-[var(--color-fg-dim)]">
          {t("compare.review.iteration", { n: review.iterations.length })}
        </span>
      )}
      <span className="ml-auto shrink-0 text-[var(--color-fg-faint)]" data-testid="compare-review-author">
        {t("compare.review.by", { author: review.author })}
      </span>
      <Tip content={t("compare.review.delete")}>
        <button
          type="button"
          data-testid="compare-review-delete"
          aria-label={t("compare.review.delete")}
          onClick={() => void confirmDeleteReview(task.id, review)}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--color-fg-faint)] hover:bg-[var(--color-hover)] hover:text-[var(--color-err)]"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </Tip>
    </div>
  );
}

/** Which iterations the review list and its diffs show. From chips: the to-iteration's
 *  base, or an earlier iteration's change, one click each; To: any iteration. */
function ReviewIterationsBar({ review, from, to, onPick }: {
  review: Review;
  from: number | null;
  to: number | null;
  onPick: (from: number | null, to: number | null) => void;
}) {
  const { t } = useTranslation("panels");
  const n = review.iterations.length;
  const end = to ?? n;
  const chip = (iteration: number | null) => (
    <button
      key={iteration ?? "base"}
      type="button"
      data-testid="compare-iteration-from"
      data-from={iteration ?? "base"}
      aria-pressed={from === iteration}
      title={iteration == null
        ? t("compare.review.baseTip", { n: end, base: review.iterations[end - 1].base_ref })
        : t("compare.review.fromTip", { k: iteration, n: end })}
      onClick={() => onPick(iteration, to)}
      className={cn(
        "h-5 shrink-0 rounded px-1.5",
        from === iteration
          ? "bg-[var(--color-sel)] text-[var(--color-fg)]"
          : "text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]",
      )}
    >
      {iteration == null ? t("compare.review.base") : t("compare.review.iteration", { n: iteration })}
    </button>
  );
  return (
    <div data-testid="compare-iterations" className="flex min-h-7 shrink-0 flex-wrap items-center gap-1 border-b border-[var(--color-border-soft)] px-2 py-1 text-[11px]">
      <span className="shrink-0 text-[var(--color-fg-faint)]">{t("compare.review.from")}</span>
      {chip(null)}
      {Array.from({ length: end - 1 }, (_, i) => chip(i + 1))}
      <ArrowRight className="h-3 w-3 shrink-0 text-[var(--color-fg-faint)]" />
      <DropdownRoot>
        <DropdownTrigger asChild>
          <button
            data-testid="compare-iteration-to"
            data-to={end}
            title={t("compare.review.toTip")}
            className="flex h-5 shrink-0 items-center gap-1 rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-1.5 text-[var(--color-fg)] hover:border-[var(--color-accent-soft)]"
          >
            {t("compare.review.iteration", { n: end })}
            <ChevronDown className="h-3 w-3 shrink-0 text-[var(--color-fg-faint)]" />
          </button>
        </DropdownTrigger>
        <DropdownMenu align="start">
          {review.iterations.map((_, i) => (
            <DropdownItem
              key={i}
              data-testid="compare-iteration-to-item"
              data-to={i + 1}
              onSelect={() => { const v = pickTo(from, i + 1, n); onPick(v.from, v.to); }}
              className="items-center"
            >
              <Check className={cn("h-3.5 w-3.5 shrink-0", i + 1 !== end && "opacity-0")} />
              <span className="text-[12px]">{t("compare.review.iteration", { n: i + 1 })}</span>
            </DropdownItem>
          ))}
        </DropdownMenu>
      </DropdownRoot>
    </div>
  );
}

/** Review mode: every thread of the shown review, in creation order. A click
 *  opens its file's diff scrolled to the thread. */
const ThreadList = memo(function ThreadList({ review, onOpen }: { review: Review; onOpen: (th: ReviewThread) => void }) {
  const { t } = useTranslation("panels");
  const [open, setOpen] = useState(() => { try { return localStorage.getItem(LS_THREADS_OPEN) !== "0"; } catch { return true; } });
  const toggle = () => setOpen(v => { persist(LS_THREADS_OPEN, v ? "0" : "1"); return !v; });
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className="shrink-0 border-b border-[var(--color-border-soft)]" data-testid="compare-threads">
      <button
        type="button"
        data-testid="compare-threads-toggle"
        aria-expanded={open}
        onClick={toggle}
        className="flex h-6 w-full items-center gap-1 px-2 text-[11px] font-medium uppercase tracking-wider text-[var(--color-fg-dim)] hover:text-[var(--color-fg)]"
      >
        <Chevron className="h-3 w-3 shrink-0" />
        {t("compare.review.threads")}
        <span className="tabular-nums text-[var(--color-fg-faint)]">{review.threads.length}</span>
      </button>
      {open && (
        <div className="max-h-[168px] overflow-auto pb-1">
          {review.threads.map(th => <ThreadRow key={th.id} thread={th} onOpen={onOpen} />)}
        </div>
      )}
    </div>
  );
});

function ThreadRow({ thread, onOpen }: { thread: ReviewThread; onOpen: (th: ReviewThread) => void }) {
  const { t } = useTranslation("panels");
  const last = thread.comments[thread.comments.length - 1];
  const resolved = !!thread.resolved;
  const outdated = !!thread.outdated;
  // An outdated thread is named where it was opened, which is where a click takes it.
  const at = outdated ? threadAnchor(thread) : thread;
  const base = at.file.split("/").pop() ?? at.file;
  const lines = at.start_line === null ? ""
    : at.end_line === null || at.end_line === at.start_line ? `:${at.start_line}`
    : `:${at.start_line}–${at.end_line}`;
  const snippet = outdated ? thread.quote.split("\n")[0] : "";
  const row = (
    <>
      <span className="shrink-0 font-mono text-[var(--color-fg-faint)]" data-testid="compare-thread-id">{thread.id}</span>
      {/* The line suffix never truncates: it is what tells two rows on one file apart. */}
      <span className="flex min-w-0 flex-1 font-mono text-[var(--color-fg)]" data-testid="compare-thread-loc">
        <span className="truncate">{base}</span>
        <span className="shrink-0">{lines}</span>
      </span>
      {outdated && (
        <span data-testid="compare-thread-outdated" className="shrink-0 rounded-full bg-[var(--color-bg-3)] px-1.5 text-[10px] text-[var(--color-fg-dim)]">
          {t("compare.review.outdated")}
        </span>
      )}
      {resolved && (
        <Check className="h-3 w-3 shrink-0 text-[var(--color-fg-faint)]" data-testid="compare-thread-resolved" aria-label={t("reviewExt.resolved")} />
      )}
      {last && (
        <span
          data-testid="compare-thread-author"
          className={cn("max-w-[40%] shrink-0 truncate", last.by === "agent" ? "text-[var(--color-accent)]" : "text-[var(--color-fg-dim)]")}
        >
          {last.by === "user" ? t("reviewExt.you") : last.author}
        </span>
      )}
      <span data-testid="compare-thread-comments" className="flex shrink-0 items-center gap-0.5 rounded bg-[var(--color-bg-3)] px-1 text-[10.5px] tabular-nums text-[var(--color-fg-dim)]">
        <MessageSquare className="h-2.5 w-2.5" />
        {thread.comments.length}
      </span>
    </>
  );
  return (
    <button
      type="button"
      data-testid="compare-thread-row"
      data-thread={thread.id}
      data-awaiting={!resolved && last?.by === "agent" ? "1" : "0"}
      data-resolved={resolved ? "1" : "0"}
      data-state={outdated ? "outdated" : resolved ? "resolved" : "open"}
      title={at.file}
      onClick={() => onOpen(thread)}
      className={cn(
        "w-full px-2.5 text-left text-[11.5px] hover:bg-[var(--color-hover)]",
        outdated ? "flex flex-col py-0.5" : "flex h-[22px] items-center gap-2",
        (resolved || outdated) && "opacity-60",
      )}
    >
      {outdated ? (
        <>
          <span className="flex h-[18px] w-full items-center gap-2">{row}</span>
          {/* The lines it was about are gone from the head; the quote says what they were. */}
          {snippet && (
            <span data-testid="compare-thread-snippet" title={thread.quote} className="block w-full truncate pl-1 font-mono text-[10.5px] text-[var(--color-fg-faint)]">
              {snippet}
            </span>
          )}
        </>
      ) : row}
    </button>
  );
}

function ReviewItem({ taskId, id, active, onSelect }: { taskId: string; id: string; active: boolean; onSelect: () => void }) {
  const review = useReview(taskId, id);
  if (!review) return null;
  return (
    <DropdownItem onSelect={onSelect} className="items-center" data-testid="compare-review-item" data-review={id}>
      <Check className={cn("h-3.5 w-3.5 shrink-0", !active && "opacity-0")} />
      <span className="truncate text-[12px]">{reviewLabel(review)}</span>
      <span className="ml-auto shrink-0 pl-2 font-mono text-[11px] text-[var(--color-fg-faint)]">{id}</span>
    </DropdownItem>
  );
}

function RefItem({ label, active, onSelect }: { label: string; active: boolean; onSelect: () => void }) {
  return (
    <DropdownItem onSelect={onSelect} className="items-center">
      <Check className={cn("h-3.5 w-3.5 shrink-0", !active && "opacity-0")} />
      <span className="truncate font-mono text-[12px]">{label}</span>
    </DropdownItem>
  );
}

function Row({ row, taskId, root, repoDir, threads, upstream, selected, onOpen, onOpenWholeFile, setCollapsed }: {
  row: FlatRow;
  taskId: string;
  root: string;
  repoDir: string;
  /** Review mode: the file's thread count, shown in place of draft comments. */
  threads?: number;
  /** Iteration K -> N: the replay conflicted here, so the diff includes upstream changes. */
  upstream?: { k: number; n: number };
  selected: boolean;
  onOpen: (path: string) => void;
  onOpenWholeFile: (path: string) => void;
  setCollapsed: React.Dispatch<React.SetStateAction<Set<string>>>;
}) {
  if (row.kind === "section") return <TestsSectionRow count={row.count} />;
  if (row.kind === "dirhdr") {
    return (
      <div className="truncate px-2.5 pb-0.5 pt-1.5 text-[11px] font-medium uppercase tracking-wider text-[var(--color-fg-dim)]">
        {row.label}
      </div>
    );
  }
  if (row.kind === "dir") {
    return <DirRow row={row} setCollapsed={setCollapsed} />;
  }
  return (
    <FileRow
      file={row.file} label={row.label} depth={row.depth}
      taskId={taskId} root={root} repoDir={repoDir} threads={threads} upstream={upstream}
      selected={selected} onOpen={onOpen} onOpenWholeFile={onOpenWholeFile}
    />
  );
}

/** A folder in tree view. No stage/discard action, unlike the Commit tab's:
 *  half of what this list shows is already committed, and a control that
 *  silently applied to only the other half would be a trap. */
function DirRow({ row, setCollapsed }: {
  row: FlatRow & { kind: "dir" };
  setCollapsed: React.Dispatch<React.SetStateAction<Set<string>>>;
}) {
  const { name, dirPath, depth, isCollapsed, collapseKey } = row;
  const toggle = () => setCollapsed(prev => {
    const n = new Set(prev);
    if (n.has(collapseKey)) n.delete(collapseKey); else n.add(collapseKey);
    return n;
  });
  return (
    <div
      data-testid="compare-dir-row"
      data-dir={dirPath}
      onClick={toggle}
      style={{ height: ROW_H, paddingLeft: 6 + depth * 12 }}
      className="flex w-full cursor-pointer items-center gap-1.5 px-2 pr-1 text-left text-[12.5px] text-[var(--color-fg)]/85 hover:bg-[var(--color-hover)]"
    >
      <ChevronRight className={cn("h-3.5 w-3.5 shrink-0 text-[var(--color-fg-faint)] transition-transform", !isCollapsed && "rotate-90")} />
      <img src={folderIconUrl(name, !isCollapsed)} alt="" className="h-4 w-4 shrink-0 file-icon" />
      <span className="flex-1 truncate font-medium">{name}</span>
    </div>
  );
}

/** One changed path. Deliberately the Commit tab's row minus the stage arrow
 *  and plus a churn column: the same glyph, icon, strike-through-when-viewed
 *  and eye toggle, so moving between the two tabs never asks you to relearn
 *  a row. */
function FileRow({ file, label, depth, taskId, root, repoDir, threads, upstream, selected, onOpen, onOpenWholeFile }: {
  file: GitFile;
  label: string;
  depth: number;
  taskId: string;
  root: string;
  repoDir: string;
  threads?: number;
  upstream?: { k: number; n: number };
  selected: boolean;
  onOpen: (path: string) => void;
  onOpenWholeFile: (path: string) => void;
}) {
  const { t } = useTranslation("panels");
  const key = file.status;
  const fullPath = repoDir ? `${repoDir}/${file.path}` : file.path;
  const viewed = useIsViewed(taskId, fullPath, file.fp);
  const commentCount = useReviewComments(s => {
    const arr = s.byTask[taskId];
    if (!arr) return 0;
    let n = 0;
    for (const c of arr) if (c.file === fullPath && !c.reviewId) n++;
    return n;
  });
  // A file deleted in the working tree has nothing to fingerprint, so its
  // viewed mark could not anchor to content.
  const canView = file.fp !== "";
  return (
    <ContextMenuRoot>
      <ContextMenuTrigger asChild>
        <div
          data-testid="compare-file-row"
          data-path={file.path}
          data-status={key}
          data-selected={selected}
          title={`${LBL[key] || key}: ${file.path}`}
          // ⌥-click reads the file instead of the comparison, mirroring the
          // Commit tab's row. Gated on canView for the same reason the eye
          // is: a deleted file has no working-tree content to open.
          onClick={e => (canView && e.altKey ? onOpenWholeFile(file.path) : onOpen(file.path))}
          style={{ height: ROW_H, paddingLeft: 6 + depth * 12 + 8 - 2 }}
          className={cn(
            "group flex w-full cursor-pointer items-center gap-2 border-l-2 pr-2.5 text-[13px]",
            selected
              ? "border-[var(--color-accent)] bg-[var(--color-sel)] text-[var(--color-fg)]"
              : "border-transparent text-[var(--color-fg-dim)] hover:bg-[var(--color-hover)] hover:text-[var(--color-fg)]",
          )}
        >
          <span
            className="inline-flex h-4 min-w-[16px] shrink-0 items-center justify-center rounded px-0.5 text-[10.5px] font-semibold"
            style={{ background: COL[key] || "var(--color-fg-dim)", color: INK[key] || "var(--color-status-ink)" }}
          >{SC[key] || key}</span>
          <img src={fileIconUrl(label)} alt="" className={cn("h-4 w-4 shrink-0 file-icon", viewed && !selected && "opacity-50")} />
          <span className={cn(
            "min-w-0 flex-1 truncate font-mono text-[12px]",
            viewed && !selected && "text-[var(--color-fg-faint)] line-through decoration-[var(--color-fg-faint)]/40",
          )}>
            {label}
          </span>
          {upstream && (
            <Tip side="left" content={t("compare.review.upstreamTip", upstream)}>
              <span data-testid="compare-upstream-chip" className="shrink-0 rounded-full bg-[var(--color-bg-3)] px-1.5 text-[10px] text-[var(--color-warn)]">
                {t("compare.review.upstream")}
              </span>
            </Tip>
          )}
          {threads !== undefined ? threads > 0 && (
            <Tip side="left" content={threads === 1 ? t("compare.review.threadOne") : t("compare.review.threadMany", { count: threads })}>
              <span data-testid="compare-thread-count" className="flex shrink-0 items-center gap-0.5 rounded bg-[var(--color-bg-3)] px-1 text-[10.5px] tabular-nums text-[var(--color-fg-dim)]">
                <MessageSquare className="h-2.5 w-2.5" />
                {threads}
              </span>
            </Tip>
          ) : commentCount > 0 && (
            <Tip side="left" content={commentCount === 1 ? t("shared.inlineCommentOne") : t("shared.inlineCommentMany", { count: commentCount })}>
              <span className="flex shrink-0 items-center gap-0.5 rounded bg-[var(--color-bg-3)] px-1 text-[10.5px] tabular-nums text-[var(--color-fg-dim)]">
                <MessageSquare className="h-2.5 w-2.5" />
                {commentCount}
              </span>
            </Tip>
          )}
          <Churn added={file.added} removed={file.removed} />
          {canView && (
            <Tip side="left" content={t("shared.openFileTip", { combo: kbd("⌥") })}>
              <button
                onClick={e => { e.stopPropagation(); onOpenWholeFile(file.path); }}
                aria-label={t("shared.openFile")}
                className={cn(
                  "flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded transition-colors",
                  "text-[var(--color-fg-dim)] hover:text-[var(--color-fg)]",
                  selected ? "opacity-100" : "opacity-30 group-hover:opacity-100",
                )}
              >
                <FileText className="h-3.5 w-3.5" />
              </button>
            </Tip>
          )}
          {canView && (
            <Tip side="left" content={viewed ? t("shared.markNotViewed") : t("shared.markViewed")}>
              <button
                onClick={e => { e.stopPropagation(); useFileViewed.getState().toggle(taskId, fullPath, file.fp); }}
                aria-pressed={viewed}
                className={cn(
                  "flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded transition-colors",
                  viewed
                    ? "text-[var(--color-accent)]"
                    : cn(
                        "text-[var(--color-fg-dim)] hover:text-[var(--color-fg)]",
                        selected ? "opacity-100" : "opacity-30 group-hover:opacity-100",
                      ),
                )}
              >
                <Eye className="h-3.5 w-3.5" />
              </button>
            </Tip>
          )}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        {canView && (<>
          <ContextMenuItem onSelect={() => onOpenWholeFile(file.path)}>
            <FileText />
            {t("shared.openFile")}
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => useFileViewed.getState().toggle(taskId, fullPath, file.fp)}>
            <Check />
            {viewed ? t("shared.markNotViewed") : t("shared.markViewed")}
          </ContextMenuItem>
        </>)}
        <ContextMenuSeparator />
        <CopyPathItems rel={fullPath} root={root} />
      </ContextMenuContent>
    </ContextMenuRoot>
  );
}
