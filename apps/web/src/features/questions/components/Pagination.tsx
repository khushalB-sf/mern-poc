import { Icon } from '../../../shared/ui/Icon';
import { Button } from '../../../shared/ui/Button';

interface Props {
  /** 1-based page number, or undefined when it is not known (a link opened cold lands part-way down the list). */
  page: number | undefined;
  /** On the first page (no cursor): nothing before it. */
  atFirst: boolean;
  /** We remember the page before this one, so Previous can go back to it. */
  canGoBack: boolean;
  /** The API gave a `nextCursor`. */
  hasNext: boolean;
  onPrevious: () => void;
  onFirst: () => void;
  onNext: () => void;
}

/**
 * Previous / Next for cursor paging. There are no page numbers to jump to: reaching page N needs page N-1's
 * last row, so you can only step. Previous works from a remembered stack of earlier cursors; a page opened from
 * a shared link has no stack, so it offers "First page" instead of a Previous that could not know where to go.
 */
export function Pagination({
  page,
  atFirst,
  canGoBack,
  hasNext,
  onPrevious,
  onFirst,
  onNext,
}: Props) {
  if (atFirst && !hasNext) return null; // everything fits on one page
  return (
    <nav
      aria-label="Pagination"
      className="flex items-center justify-between gap-3 rounded-xl border border-line bg-surface p-3 shadow-sm"
    >
      {atFirst || canGoBack ? (
        <Button size="sm" disabled={atFirst} onClick={onPrevious}>
          <Icon name="chevronLeft" />
          Previous
        </Button>
      ) : (
        <Button size="sm" onClick={onFirst}>
          <Icon name="chevronLeft" />
          First page
        </Button>
      )}
      <p className="text-sm text-ink-soft">
        {page === undefined ? 'More results' : `Page ${page}`}
      </p>
      <Button size="sm" disabled={!hasNext} onClick={onNext}>
        Next
        <Icon name="chevronRight" />
      </Button>
    </nav>
  );
}
