import { useEffect, useRef, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useT, type Translate } from '@/i18n'
import { cn } from '@/lib/utils'

/** Multi-select over the rows currently shown: a row that leaves the list (filter, delete) drops out of the selection. */
export function useSelection(ids: string[]) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set())
  const selected = ids.filter((id) => picked.has(id))
  return {
    selected,
    total: ids.length,
    has: (id: string) => picked.has(id),
    toggle: (id: string) =>
      setPicked((prev) => {
        const next = new Set(prev)
        if (!next.delete(id)) next.add(id)
        return next
      }),
    toggleAll: () => setPicked(selected.length === ids.length ? new Set() : new Set(ids)),
    clear: () => setPicked(new Set()),
  }
}

export type Selection = ReturnType<typeof useSelection>

export function SelectBox({
  checked,
  indeterminate = false,
  onChange,
  label,
  className,
}: {
  checked: boolean
  indeterminate?: boolean
  onChange: () => void
  label: string
  className?: string
}) {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate && !checked
  }, [indeterminate, checked])
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      onChange={onChange}
      onClick={(event) => event.stopPropagation()}
      aria-label={label}
      title={label}
      className={cn('accent-brand size-4 shrink-0 cursor-pointer', className)}
    />
  )
}

/** Select-all box plus the actions for the selected rows; the actions only show once something is selected. */
export function BulkBar({ selection, children, className }: { selection: Selection; children: ReactNode; className?: string }) {
  const t = useT()
  const count = selection.selected.length
  if (selection.total === 0) return null
  return (
    <div className={cn('flex min-h-10 flex-wrap items-center gap-2 px-4 py-1.5 text-xs', count > 0 ? 'bg-brand/5' : 'text-muted-foreground', className)}>
      <label className="flex cursor-pointer items-center gap-2">
        <SelectBox
          checked={count > 0 && count === selection.total}
          indeterminate={count > 0}
          onChange={selection.toggleAll}
          label={t('bulk.select_all')}
        />
        {count > 0 ? t('bulk.selected', { count, total: selection.total }) : t('bulk.select_all')}
      </label>
      {count > 0 ? (
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {children}
          <Button size="icon-sm" variant="ghost" title={t('bulk.clear')} aria-label={t('bulk.clear')} onClick={selection.clear}>
            <X />
          </Button>
        </div>
      ) : null}
    </div>
  )
}

/** Runs one request per row, in order, and reports how many went through and which did not. */
export async function runBulk<T>(items: T[], action: (item: T) => Promise<unknown>, t: Translate, name: (item: T) => string) {
  let done = 0
  const failed: string[] = []
  for (const item of items) {
    try {
      await action(item)
      done += 1
    } catch (error) {
      failed.push(`${name(item)}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (done > 0) toast.success(t('bulk.done', { count: done }))
  if (failed.length > 0) {
    toast.error(t('bulk.failed', { count: failed.length, detail: failed.slice(0, 3).join('; ') + (failed.length > 3 ? '…' : '') }))
  }
  return { done, failed: failed.length }
}
