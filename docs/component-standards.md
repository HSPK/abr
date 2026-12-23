# Web component standards

Use one implementation per interaction. Look for an existing control and its
callers before adding markup. Share the behavior, not the business decision:
the caller owns the target, data, permissions, save and retry policy.

## Where code belongs

- `web/src/components/` owns feature-independent Solid/Kobalte controls. Import
  controls from their module; `index.ts` only re-exports primitives. No feature
  imports, including types and lazy imports. Only `Modal` and `Notice` bridge
  existing application state; new controls take props and callbacks.
- `web/src/shared/` owns non-visual helpers. Do not import UI modules or put
  JSX here. Keep pure transforms independent of Solid when possible.
- `web/src/features/<area>/` owns domain-specific composition. For example,
  both file browsers use `machines/file-toolbar.tsx` but supply different Home
  destinations. Do not move a domain component into the shared barrel just
  because a second page uses it.

## Reuse guide

| Need | Use | Keep at the call site |
| --- | --- | --- |
| Search | `SearchInput`, `InventoryToolbar` | Accessible name, query, IME handling, result navigation and submission |
| Lists and state | `InventoryRow`, `SessionIndicator`, `sessionChoice` | Selection, status computation, drag and virtualization |
| Filters and removable values | `FilterMenu`, `ActiveFilterChips`, `RemovableChip` | Filter values, clear action and focus destination |
| Selects | `SelectControl`, `SearchSelectControl`, `Picker`, `PickerList` | Options, capability checks and disabled reasons |
| Menus and dialogs | `ContextMenuSurface`, `Modal`, `DialogActions` | Menu items, cancellation policy, opener and focus restoration |
| Feedback | `Notice`, `CompactNotice`, `EmptyState`, `LoadingPlaceholder`, `UsageMeter` | Error recovery, data availability, units and labels |
| Editing and tabs | `inlineEditKey`, `nextTabIndex` | Save on blur, cancel before blur, tab activation, reordering and closing |
| Copy and image input | `copyText`, `createCopyFeedback`, `transferImages` | Copy target, editor insertion point, attachment order and undo |
| Files | `FileNavigation`, `createUploadPicker`, `FilePaneNote` | Session or machine binding, path and online state |

Use native elements where their semantics differ. A combobox input is not a
standalone search field. A file tree is not an inventory row. A specialized
menu still uses the shared surface; do not replace its keyboard model.

## Behavior and styles

- Preserve IDs, accessible names, data attributes and hit targets. Give icon
  buttons `aria-label` or `aria-labelledby`, not a tooltip alone. Label a
  meaningful indicator; mark it decorative when adjacent text conveys status.
  Never infer a zero value from missing usage data.
- Keep reactive props live. Use `useSecondClock` for live durations rather
  than a timer per row. Do not remount rows or inputs on selection changes.
  Clean up timers and listeners; ignore stale async results after disposal.
- Put base styles beside their control and global tokens in `styles/` or
  `components/`. Feature CSS scopes layout to the feature. Use existing size
  variables and toolbar highlights instead of copying background, focus,
  border or shadow rules. Keep reduced motion and forced colors usable.

## Enforcement

`npm run check:structure` runs in both `npm run check` and `npm run build`.
`scripts/component-rules.mjs` checks module boundaries, literal JSX control
markers, Kobalte content surfaces, icon button names, direct clipboard writes, shared token
overrides and unscoped base selectors. It does not infer arbitrary runtime
strings, CSS cascade outcomes or visual equivalence.

For a new shared interaction, migrate equivalent callers and remove the old
paths. Add a narrow ownership rule only when there is an unambiguous marker.
Cover both a violation and a valid use in `test/unit/architecture.test.mjs`.
Exercise the affected browser fixtures on desktop and phone, including
keyboard, touch, focus and layout. Do not add per-page opt-outs.
