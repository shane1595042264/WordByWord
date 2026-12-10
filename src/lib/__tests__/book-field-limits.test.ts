import { describe, it, expect } from 'vitest'
import { BOOK_FIELD_MAX, capBookField } from '../book-field-limits'

describe('capBookField', () => {
  it('leaves text within the bound unchanged', () => {
    expect(capBookField('A Short Title')).toBe('A Short Title')
    expect(capBookField('a'.repeat(BOOK_FIELD_MAX))).toBe('a'.repeat(BOOK_FIELD_MAX))
  })

  it('cuts a 600-char title to the bound', () => {
    expect(capBookField('a'.repeat(600))).toHaveLength(BOOK_FIELD_MAX)
  })

  // Zod's .max() counts UTF-16 units, so an emoji straddling unit 500 must go whole.
  it('never splits a surrogate pair at the boundary', () => {
    const out = capBookField('a'.repeat(499) + '😀'.repeat(10))
    expect(out).toBe('a'.repeat(499))
    expect(out.length).toBeLessThanOrEqual(BOOK_FIELD_MAX)
  })

  it('keeps a pair that ends exactly on the bound', () => {
    expect(capBookField('a'.repeat(498) + '😀'.repeat(10))).toBe('a'.repeat(498) + '😀')
  })

  it('drops whitespace left at the cut', () => {
    expect(capBookField('a'.repeat(499) + ' tail and more')).toBe('a'.repeat(499))
  })
})
