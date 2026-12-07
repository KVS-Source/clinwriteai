// The API keeps its own copy of the source-category display names (it searches on them) and the web
// renders them through its English translations, in dropdowns and the Category column. They must stay
// identical, or a search for what the Category column shows stops matching.

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { SOURCE_CATEGORY_LABEL, SOURCE_CATEGORIES } from './source-categories.js'
import { SOURCE_CATEGORIES as WEB_CATEGORIES } from '../../../../../web/src/utils/sourceCategories.js'
import en from '../../../../../web/src/i18n/en.json'

const english = (key: string) => key.split('.').reduce<unknown>((o, part) => (o as Record<string, unknown>)[part], en)

describe('source category labels', () => {
  it('match the web list exactly (same values, same order, same display names)', () => {
    expect(WEB_CATEGORIES.map(c => c.value)).toEqual([...SOURCE_CATEGORIES])
    const { other, ...offered } = SOURCE_CATEGORY_LABEL
    expect(Object.fromEntries(WEB_CATEGORIES.map(c => [c.value, english(c.labelKey)]))).toEqual(offered)
    expect(english('component.source_categories.other')).toBe(other)
  })

  it('match the built-in rows the migrations insert', () => {
    // Clinical Writing types seeded in migration 116; cross-module types seeded in migration 129.
    const sqls = [
      '../../../../prisma/migrations/00000000000116_source_categories/migration.sql',
      '../../../../prisma/migrations/00000000000129_cross_module_source_categories/migration.sql',
    ].map(p => readFileSync(new URL(p, import.meta.url), 'utf8')).join('\n')
    const rows = [...sqls.matchAll(/\('srccat-[a-z-]+',\s*'(\w+)',\s*'((?:[^']|'')+)'/g)].map(m => [m[1], m[2]!.replace(/''/g, "'")])
    const { other: _other, ...offered } = SOURCE_CATEGORY_LABEL
    expect(rows).toEqual(Object.entries(offered))
  })
})
