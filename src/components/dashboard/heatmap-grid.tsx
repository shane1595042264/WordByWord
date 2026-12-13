'use client'

import { memo, useCallback, useRef, useState } from 'react'
import type { FocusEvent, KeyboardEvent } from 'react'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import type { Section } from '@/lib/db/models'

interface HeatmapGridProps {
  sections: Section[]
  onSectionClick?: (sectionId: string) => void
}

function isInProgress(section: Section): boolean {
  return !section.isRead && section.scrollProgress != null && section.scrollProgress > 0
}

// Memoized: one Radix Tooltip per section adds up (657 on the largest book), and
// typing in the sibling search box re-renders this subtree for no reason. Both props
// are referentially stable unless the book data actually reloads.
export const HeatmapGrid = memo(function HeatmapGrid({ sections, onSectionClick }: HeatmapGridProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  // Roving tabindex: the whole map is one Tab stop (KAN-446). Otherwise a keyboard user
  // tabs through every square to reach the chapter search and list below it. The stop is
  // the square focused last, or else where the reader would carry on: the first unread one.
  const [focusedId, setFocusedId] = useState<string | null>(null)
  const interactive = !!onSectionClick

  let tabbableIndex = focusedId ? sections.findIndex(s => s.id === focusedId) : -1
  if (tabbableIndex === -1) tabbableIndex = Math.max(0, sections.findIndex(s => !s.isRead))

  const handleFocus = useCallback((e: FocusEvent<HTMLDivElement>) => {
    const id = (e.target as HTMLElement).dataset.sectionId
    if (id) setFocusedId(id)
  }, [])

  const handleKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    const buttons = containerRef.current?.querySelectorAll<HTMLButtonElement>('button[data-section-id]')
    if (!buttons?.length) return
    const current = Array.prototype.indexOf.call(buttons, e.target)
    if (current === -1) return
    // Squares are a fixed size in a wrapping row, so every full row has as many as the first.
    const firstTop = buttons[0].offsetTop
    let columns = 0
    while (columns < buttons.length && buttons[columns].offsetTop === firstTop) columns++

    let next: number
    switch (e.key) {
      case 'ArrowRight': next = current + 1; break
      case 'ArrowLeft': next = current - 1; break
      case 'ArrowDown': next = current + columns; break
      case 'ArrowUp': next = current - columns; break
      case 'Home': next = 0; break
      case 'End': next = buttons.length - 1; break
      default: return
    }
    e.preventDefault()
    if (next < 0 || next >= buttons.length) return
    buttons[next].focus()
  }, [])

  return (
    <TooltipProvider>
      <div
        ref={containerRef}
        className="flex flex-wrap gap-[5px]"
        {...(interactive
          ? {
              role: 'group',
              'aria-label': `Reading map, ${sections.length} sections. Use the arrow keys to move between sections.`,
              onFocus: handleFocus,
              onKeyDown: handleKeyDown,
            }
          : {
              role: 'img',
              'aria-label': `Reading map: ${sections.filter(s => s.isRead).length} of ${sections.length} sections read, ${sections.filter(isInProgress).length} in progress`,
            })}
      >
        {sections.map((section, i) => {
          // Same three states as the chapter list below (chapter-accordion.tsx): isRead wins,
          // otherwise any scroll progress means the section was started.
          const inProgress = isInProgress(section)
          const status = section.isRead
            ? 'Read'
            : inProgress
              ? `In progress (${Math.round(section.scrollProgress!)}%)`
              : 'Unread'
          const state = section.isRead ? 'read' : inProgress ? 'in-progress' : 'unread'
          const color = section.isRead
            ? 'bg-primary hover:bg-primary/80'
            : inProgress
              ? 'bg-highlight hover:bg-highlight/80'
              : 'bg-foreground/10 hover:bg-foreground/20'
          return (
            <Tooltip key={section.id}>
              <TooltipTrigger asChild>
                {interactive ? (
                  <button
                    data-state={state}
                    data-section-id={section.id}
                    tabIndex={i === tabbableIndex ? 0 : -1}
                    onClick={() => onSectionClick?.(section.id)}
                    aria-label={`${section.title} — ${status}, pages ${section.startPage}-${section.endPage}`}
                    className={`size-4 rounded-[4px] transition-[background-color,transform] duration-150 cursor-pointer outline-none hover:scale-125 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card motion-reduce:hover:scale-100 ${color}`}
                  />
                ) : (
                  // The landing demo has nothing to open, so its squares are not controls.
                  <span
                    aria-hidden="true"
                    data-state={state}
                    className={`size-4 rounded-[4px] transition-[background-color,transform] duration-150 hover:scale-125 motion-reduce:hover:scale-100 ${color}`}
                  />
                )}
              </TooltipTrigger>
              <TooltipContent>
                <p className="text-xs">{section.title}</p>
                <p className="text-xs text-muted-foreground">
                  {status} — Pages {section.startPage}-{section.endPage}
                </p>
              </TooltipContent>
            </Tooltip>
          )
        })}
      </div>
    </TooltipProvider>
  )
})
