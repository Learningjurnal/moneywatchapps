# MoneyWatch Pro — Institutional Financial Design System

**DESIGN.md · Version 8.0 · Final**
**Status:** Canonical design and UI/UX engineering standard
**Product:** MoneyWatch Pro — Indonesian equity market analytics and portfolio management
**Platform:** Web application, responsive desktop and mobile

> **Institutional Precision. Quiet Elegance. Quantitative Clarity.**
> Every pixel must serve a purpose. Every number must tell the truth. Every interaction must improve decision-making.

---

## 0. Purpose and authority

This document defines the visual language, interaction patterns, component behavior, data presentation rules, accessibility requirements, and implementation quality gates for MoneyWatch Pro.

It is the canonical reference for product designers, frontend engineers, and contributors. New pages and components MUST follow this system. Existing implementations SHOULD be migrated progressively without breaking established functionality.

### 0.1 Product positioning
MoneyWatch Pro is a professional analytics and asset-management workspace for the Indonesia Stock Exchange (IDX). It is designed for investors, analysts, portfolio managers, and data-driven traders who need clear, trustworthy, and efficient access to market and portfolio information.

The product must feel:
- **Professional:** restrained, precise, and credible.
- **Analytical:** optimized for comparison, investigation, and decision-making.
- **Transparent:** clear about source, timestamp, freshness, and uncertainty.
- **Efficient:** high information density without visual clutter.
- **Consistent:** predictable behavior across every module and screen size.

### 0.2 Normative language
The terms **MUST**, **MUST NOT**, **SHOULD**, **SHOULD NOT**, and **MAY** indicate requirement strength.
- MUST / MUST NOT: mandatory product standard.
- SHOULD / SHOULD NOT: strong recommendation; deviations require a clear reason.
- MAY: optional implementation choice.

### 0.3 Design principles
1. **Quiet Luxury & Restraint** — use a disciplined palette, purposeful contrast, and restrained effects. Avoid decorative neon, excessive gradients, and visual noise.
2. **Quantitative Clarity** — numbers, units, labels, and comparisons must be easy to scan and interpret.
3. **Purposeful Information Density** — show relevant information efficiently while preserving hierarchy and breathing room.
4. **Data Integrity & Provenance** — never imply that estimated, delayed, stale, incomplete, or simulated information is live or verified.
5. **Progressive Disclosure** — prioritize common actions and reveal advanced options when needed.
6. **Accessible by Design** — do not rely on color alone; support keyboard, readable contrast, and responsive use.
7. **Performance as UX** — interface responsiveness is part of product quality.

---

## 1. Brand and visual direction

### 1.1 Visual identity
The visual identity combines:
- The information density and analytical seriousness of professional financial terminals.
- The clarity and interaction discipline of modern productivity software.
- The typography, spacing, and compositional refinement of premium consumer software.

MoneyWatch Pro MUST NOT imitate another product's branding, proprietary layouts, or visual assets. References are directional only.

### 1.2 Visual hierarchy
Every page SHOULD establish the following hierarchy:
1. Page purpose and primary action.
2. Primary decision metric or key insight.
3. Main analytical content.
4. Supporting metrics, filters, and context.
5. Metadata, explanations, and secondary actions.

Use size, weight, spacing, alignment, and contrast before adding more colors.

### 1.3 Effects and decoration
- Use gradients only as subtle ambient lighting or depth, never as the primary information hierarchy.
- Use blur and frosted-glass effects sparingly. Do not apply them to large, frequently updated data surfaces.
- Shadows MUST communicate elevation, not decoration.
- Grid patterns and background textures MUST remain subordinate to content.
- Avoid excessive rounded cards, nested containers, and repeated borders.

---

## 2. Color architecture and semantic tokens

### 2.1 Color layers
The palette has three layers:
1. Neutral surfaces and typography.
2. One primary interaction accent.
3. Financial semantic colors reserved for market and portfolio meaning.

Color tokens MUST be centralized. Components MUST NOT introduce arbitrary one-off colors when an existing token is suitable.

### 2.2 Dark theme — Obsidian Slate
| Token | Value | Intended use |
|---|---|---|
| `--color-bg` | `#080A0F` | Application canvas |
| `--color-surface-1` | `#0F131D` | Main cards, panels, topbar |
| `--color-surface-2` | `#161B28` | Inputs, nested panels, table headers |
| `--color-surface-3` | `#1E2536` | Hover surfaces, secondary controls |
| `--color-surface-4` | `#2A3348` | Selected rows and stronger highlights |
| `--color-text-primary` | `#F8FAFC` | Primary text |
| `--color-text-secondary` | `#CBD5E1` | Secondary text and labels |
| `--color-text-muted` | `#94A3B8` | Supporting text |
| `--color-text-subtle` | `#64748B` | Low-priority metadata; never critical content |
| `--color-border` | `rgba(255,255,255,.07)` | Subtle separators |
| `--color-border-strong` | `rgba(255,255,255,.12)` | Interactive boundaries |
| `--color-accent` | `#3B82F6` | Primary actions, links, active navigation |
| `--color-accent-hover` | `#2563EB` | Accent hover |
| `--color-accent-soft` | `rgba(59,130,246,.12)` | Selected and informational surfaces |

### 2.3 Light theme — Alabaster Slate
| Token | Value | Intended use |
|---|---|---|
| `--color-bg` | `#F8FAFC` | Application canvas |
| `--color-surface-1` | `#FFFFFF` | Main cards and panels |
| `--color-surface-2` | `#F1F5F9` | Nested panels and inputs |
| `--color-surface-3` | `#E2E8F0` | Hover and selected surfaces |
| `--color-surface-4` | `#CBD5E1` | Stronger highlights |
| `--color-text-primary` | `#0F172A` | Primary text |
| `--color-text-secondary` | `#334155` | Secondary text |
| `--color-text-muted` | `#475569` | Supporting text |
| `--color-text-subtle` | `#64748B` | Low-priority metadata |
| `--color-border` | `rgba(15,23,42,.10)` | Subtle separators |
| `--color-border-strong` | `rgba(15,23,42,.18)` | Interactive boundaries |
| `--color-accent` | `#2563EB` | Primary actions and links |
| `--color-accent-hover` | `#1D4ED8` | Accent hover |
| `--color-accent-soft` | `rgba(37,99,235,.10)` | Selected and informational surfaces |

### 2.4 Financial semantic colors
Semantic colors communicate financial meaning only. They MUST NOT be used as general decoration.

| Token | Dark theme | Light theme | Meaning |
|---|---|---|---|
| `--color-positive` | `#10B981` | `#047857` | Gain, positive return, inflow |
| `--color-negative` | `#F43F5E` | `#BE123C` | Loss, negative return, outflow |
| `--color-warning` | `#F59E0B` | `#B45309` | Caution, estimate, delayed or stale disclosure |
| `--color-info` | `#60A5FA` | `#1D4ED8` | Neutral information |
| `--color-neutral` | `#94A3B8` | `#475569` | Unchanged or non-directional state |

Positive and negative colors MUST be accompanied by a sign, label, icon, or other non-color cue. Do not assume green universally means buy or red universally means sell.

### 2.5 Color usage rules
- Text contrast MUST meet WCAG 2.2 AA: at least 4.5:1 for normal text and 3:1 for large text and meaningful UI graphics.
- A 7:1 contrast target SHOULD be used for critical small text where practical; it is not a universal requirement for every text element.
- Disabled controls may use reduced contrast but MUST remain identifiable.
- Never use `--color-text-subtle` for essential values, warnings, or instructions without verifying contrast.
- Color tokens MUST be tested in both themes and in their actual component contexts.

---

## 3. Typography system

### 3.1 Font families
- **Primary UI font:** Inter.
- **Display/headings:** Plus Jakarta Sans, with Inter fallback.
- **Financial numeric font:** JetBrains Mono or Fira Code.
- Use locally hosted or approved font sources where licensing and performance permit.

```css
font-family: Inter, "Plus Jakarta Sans", system-ui, sans-serif;
```

Numeric stack:
```css
font-family: "JetBrains Mono", "Fira Code", ui-monospace, monospace;
font-variant-numeric: tabular-nums lining-nums;
font-feature-settings: "tnum" 1, "lnum" 1;
```

### 3.2 Type scale
| Role | Suggested size | Weight | Notes |
|---|---|---|---|
| Display | 32–40px | 600–700 | Landing page only |
| Page title | 24–28px | 600–700 | One per page |
| Section title | 16–20px | 600 | Analytical sections |
| Card title | 13–15px | 600 | Compact hierarchy |
| Body | 13–14px | 400–500 | Main interface copy |
| Table | 12–13px | 400–600 | Dense but readable |
| Caption | 11–12px | 400–500 | Supporting metadata |
| Micro label | 10–11px | 500–600 | Use sparingly |

### 3.3 Numeric typography
- Financial values SHOULD use tabular numerals.
- Align comparable numeric columns to the right.
- Use consistent decimal precision within a column.
- Use monospace for dense numeric sequences, ticker codes, timestamps, and technical identifiers where it improves scanning.
- Ticker symbols MAY use the primary UI font if weight and spacing preserve legibility.
- Do not use monospace for every number if it harms readability in large display metrics.

### 3.4 Copy and labels
- Use concise, unambiguous labels.
- Include units where a number could be misinterpreted.
- Prefer explicit terms such as `Market Value`, `Average Cost`, `Unrealized P&L`, and `Last Updated`.
- Avoid unexplained abbreviations. Provide a tooltip or glossary for specialized metrics.

---

## 4. Layout, spacing, and responsive grid

### 4.1 Spacing scale
Use a 4px base scale:
- `--space-1`: 4px
- `--space-2`: 8px
- `--space-3`: 12px
- `--space-4`: 16px
- `--space-5`: 20px
- `--space-6`: 24px
- `--space-8`: 32px
- `--space-10`: 40px
- `--space-12`: 48px
- `--space-16`: 64px

### 4.2 Shape and elevation
- `--radius-sm`: 6px (Badges, compact controls)
- `--radius-md`: 10px (Inputs, buttons, cards)
- `--radius-lg`: 14px (Large panels and dialogs)
- `--radius-xl`: 18px (Hero surfaces only)
- `--shadow-sm`: Subtle (Menus and small elevation)
- `--shadow-md`: Moderate (Dialogs and floating panels)
- `--shadow-lg`: Strong but restrained (Modal overlays)

Avoid stacking multiple shadows and borders on the same surface.

### 4.3 Responsive breakpoints
- Below 640px: Mobile; single-column priority layout
- 640–767px: Large mobile / compact tablet
- 768–1023px: Tablet; selective two-column layout
- 1024–1279px: Desktop; standard workspace
- 1280–1535px: Wide desktop; multi-panel workspace
- 1536px and above: Large analytical workspace with controlled max-width

### 4.4 Responsive principles
- Mobile is a deliberate information-priority layout, not a compressed desktop screen.
- Keep primary actions and critical metrics visible.
- Tables MAY scroll horizontally when necessary; preserve row identity and key columns.
- Navigation MUST provide a clear mobile alternative.
- Dialogs MUST fit within the viewport and remain operable.
- Avoid horizontal page overflow.
- Support browser zoom without clipped content.

### 4.5 Whitespace and grouping
Replace the absolute concept of "zero wasteland" with **purposeful whitespace**.
- Group related metrics by meaning and task.
- Separate information when it serves a distinct analytical purpose.
- Do not create cards solely for decoration.
- Do not combine unrelated metrics merely to reduce card count.
- Use whitespace to establish hierarchy and reduce cognitive load.

---

## 5. Component design system

Every reusable component MUST define its anatomy, variants, states, keyboard behavior, responsive behavior, and content rules.

### 5.1 Buttons
- Required variants: Primary, Secondary, Tertiary/Ghost, Destructive, Icon button.
- Required states: Default, hover, active, focus-visible, disabled, loading.
- Rules: Use action-oriented labels; do not use color alone to distinguish destructive actions; prevent accidental duplicate submission on loading; icon-only buttons MUST have an accessible label.

### 5.2 Inputs and forms
- Required states: Default, focus, filled, disabled, read-only, invalid, loading.
- Rules: Every field MUST have a persistent label (placeholder text MUST NOT replace a label); validation messages MUST explain how to resolve; preserve user input after recoverable errors; group advanced options using progressive disclosure.

### 5.3 Cards and metric panels
Metric cards SHOULD include: Metric label, Primary value, Unit or currency, Comparison period or context, Direction or change, Timestamp or source when freshness matters.

### 5.4 Badges and status labels
Recommended categories: Positive/success, Negative/risk, Warning/disclosure, Informational, Neutral. Status labels SHOULD include text, not only a colored dot.

### 5.5 Tabs, accordions, and navigation
- Use tabs for peer-level views within the same context.
- Use accordions for optional details, not primary navigation.
- Preserve active state and keyboard accessibility.
- Use breadcrumbs when they materially clarify hierarchy.
- Navigation labels MUST be stable and predictable.

### 5.6 Dialogs, popovers, and tooltips
- Dialogs MUST support Escape where appropriate, focus management, and return focus to the trigger.
- Tooltips are for brief definitions, not essential instructions.
- Do not nest dialogs unless there is a compelling, tested reason.

### 5.7 Feedback components
Provide consistent patterns for: Toast notifications, Inline validation, Page-level alerts, Confirmation dialogs, Empty states, Error states, Loading states, Connection status.

---

## 6. Navigation and information architecture

### 6.1 Navigation model
Stable navigation structure with primary product navigation, contextual page navigation, clear active state, account/preference access, and responsive mobile navigation.

### 6.2 Page structure
1. Breadcrumb or section context, if needed.
2. Page title and concise description.
3. Primary action(s).
4. Key metrics or summary.
5. Filters and time controls.
6. Main analysis surface.
7. Supporting details and provenance.

### 6.3 Search and filtering
- Search MUST be discoverable and clearly labeled.
- Filters SHOULD show active selections and provide a clear reset action.
- Debounce text search where it reduces unnecessary requests.
- Provide an explicit empty-result state distinct from loading or error states.

---

## 7. Financial data visualization

Charts are analytical instruments, not decoration. Every chart MUST provide clear title/metric, time range/interval, axis labels/units, legend, tooltip with precise values/timestamps, source/freshness context, and empty/loading/error states.
- Supported types: Candlestick, Volume bars, Line, Area, Bar, Donut, Heatmap, Drawdown, Benchmark comparison.
- Bullish/bearish colors MUST be consistent and supported by signs, labels, or shape.
- Missing values MUST remain distinguishable from zero.

---

## 8. Financial tables and data presentation

- Text/ticker/category columns: left aligned.
- Prices, quantities, percentages, ratios, financial amounts: right aligned with tabular numerals.
- Support sorting, filtering, pagination/virtualization, sticky header, sticky first column where helpful, and clear empty/loading/error states.
- State currency explicitly (`IDR` or `Rp`) and distinguish `0` from unavailable/missing values.

---

## 9. Data integrity, provenance, and freshness

### 9.1 Data status taxonomy
Live, Delayed, Stale, Estimated, Simulated, Historical, Incomplete, Unavailable, Market closed. A status MUST reflect the actual data pipeline and source contract.

### 9.2 Freshness and timestamps
Show `Last updated` where freshness affects a decision; use WIB (`Asia/Jakarta`) default; market closure MUST NOT automatically classify the last valid closing price as stale.

### 9.3 Provenance, failure, and fallback
Disclose provider/source, timestamp, interval, and calculation method. Never silently replace missing live data with historical data or zero.

---

## 10. Interaction and motion

### 10.1 Interaction principles
Every interactive element MUST provide a visible response; prevent duplicate submissions; confirm destructive actions; preserve user work after recoverable failures.

### 10.2 Motion tokens
- `--motion-fast`: 120ms (Hover and small state changes)
- `--motion-standard`: 180–220ms (Menus, tabs, panels)
- `--motion-emphasis`: 260–320ms (Dialog entrance and larger transitions)

Use restrained easing. Respect `prefers-reduced-motion`. Avoid continuous decorative animation.

### 10.3 State requirements & progressive disclosure
Account for Default, Hover, Focus-visible, Active/pressed, Disabled, Loading, Success, Error, Empty. Keep search, primary filters, and primary actions discoverable.

---

## 11. Dashboard and analytical workspace

The dashboard SHOULD answer: 1. Current state, 2. What changed, 3. What needs attention, 4. Where to investigate further. Maintain metric hierarchy (Primary, Secondary, Diagnostic, Metadata) and sensible defaults for personalization.

---

## 12. Landing page and authentication

- Landing page: executive trading desk tone, Obsidian canvas, concise hero, one primary CTA, any sample market data labeled as sample/illustrative/simulated.
- Authentication: visible labels and validation, accessible password visibility controls, safe error messages, loading/retry states.

---

## 13. Accessibility and usability

Target **WCAG 2.2 AA**:
- Contrast >= 4.5:1 (normal text), >= 3:1 (large text & meaningful graphics).
- Keyboard operable with visible focus indicators.
- Programmatic labels for inputs and accessible names for icon controls.
- Motion respects `prefers-reduced-motion`.
- Touch targets SHOULD be at least `24 × 24 CSS px`, with `44 × 44 px` preferred for primary touch interactions.

---

## 14. Loading, empty, error, and connection states

- Use skeletons when layout is predictable; preserve existing content during background refresh.
- Empty states explain what is empty, why, and next action.
- Error states use clear language, provide recovery action, preserve input, and never expose secrets or stack traces.
- Keep connection status separate from data freshness.

---

## 15. Performance and rendering guidelines

Use virtualization for large tables, lazy loading for heavy modules, debounce user search, cache per source contract, and avoid expensive blur/filter effects on frequently updated surfaces.

---

## 16. Theme parity

Dark and light themes MUST provide equivalent functionality and hierarchy. Charts MUST use theme-aware grids, labels, tooltips, and series colors. Never simply invert colors.

---

## 17. Iconography and imagery

Use one consistent icon family with consistent stroke weight. Icon-only controls MUST have accessible names. Avoid decorative stock imagery inside analytical workspaces.

---

## 18. Content and localization

Default market context: Indonesia and IDX (`Asia/Jakarta` / WIB). Currency MUST be explicit. Use consistent Indonesian or English terminology within a given context.

---

## 19. Security and trust in interface design

Never display passwords, API keys, access tokens, or secrets in UI. Confirm high-impact or irreversible actions. Clearly distinguish read-only, editable, and pending states.

---

## 20. UI quality assurance and release gate

- **Visual consistency:** approved color tokens, typography/numeric formatting, spacing/radius rules, hierarchy, dark & light themes.
- **Financial data integrity:** accurate source/timestamp, clear status taxonomy, missing != 0, clear units/precision.
- **Interaction & accessibility:** discoverable primary actions, all states, keyboard navigation, WCAG 2.2 AA contrast, reduced-motion, actionable validation.
- **Responsive & performance:** mobile/tablet/desktop tested, no horizontal page overflow, usable tables/charts on small screens.

---

## 21. Implementation guidance

Design tokens SHOULD live in a central theme or token file. Avoid hard-coded colors, spacing, and typography when a token exists. Document shared components and any documented exceptions.

---

## 22. Final design doctrine

MoneyWatch Pro is designed to earn trust through clarity, precision, consistency, and honest representation of financial information.

The product MUST prioritize:
1. Truthful data over visual polish.
2. Clear hierarchy over decorative complexity.
3. Useful density over clutter.
4. Consistent interaction over novelty.
5. Accessible readability over visual fashion.
6. Measured performance over unnecessary effects.

> **Every pixel must serve a purpose. Every number must tell the truth. Every interaction must improve decision-making.**

---

**Document owner:** MoneyWatch Pro Product / Design
**Version:** 8.0
**Supersedes:** DESIGN.md v7.0
**Review:** Update when the product's design language, component architecture, or data presentation requirements materially change.
