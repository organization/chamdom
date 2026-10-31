# Style and layout

## Context

chamdom computes styles with Stylo and lays out boxes with taffy and Parley. The Rust side lives in `crates/chamdom` (`styling.rs`, `sheets.rs`, `cssom.rs`, `layout/`), and the JavaScript side in `napi/chamdom/src-js/impl` (`style.ts`, `cssom.ts`, `states.ts`, `geometry.ts`, `rendering.ts`).

## Style

Stylo (crate `stylo`, library `style`) runs in servo mode. It comes from the `chamdom` branch of [organization/stylo](https://github.com/organization/stylo), a fork of `servo/stylo` that starts from its `main` branch. The workspace `Cargo.toml` patches every Stylo crate to that branch, and `Cargo.lock` pins the commit. `stylo_taffy` is copied into `vendor/stylo_taffy` from its 0.3.0-beta.4 release, with Blitz's changes for that Stylo applied. Each document gets one `Stylist`, created on its first style query.

The fork adds `:dir()`, `:heading` and `:heading()` to the servo selector parser, and lets the servo build parse `@container`, the `container` shorthand and `@page` when their prefs are on. It also builds the standard properties and values that upstream compiles only for Gecko, such as scroll snapping, column rules, the `break-*` values, motion path, `contain-intrinsic-*`, SVG presentation properties and the ruby `display` types, each behind a `layout.css.*.enabled` pref. It also adds the CSS gap decoration properties, which upstream Stylo does not define: `row-rule-*`, `rule-*`, `*-rule-inset-*`, `*-rule-break`, `*-rule-visibility-items` and `rule-overlap`. `column-rule-color`, `column-rule-style` and `column-rule-width` now take lists with `repeat()`. The width, style and color lists animate discretely. The servo build also evaluates the standard media features that upstream leaves out, such as `color`, `monochrome`, `device-aspect-ratio`, `overflow-block`, `update`, `prefers-reduced-motion`, `forced-colors` and `scripting`. They report what a desktop browser with an sRGB display and no user preferences would. Colors follow the current CSS Color 4 and 5 rules for missing and powerless components, `color-layers()` and the `palette-mix()` value of `font-palette` are parsed, and the servo selector parser accepts the view transition pseudo-elements.

The servo selector parser also takes the class prefix selector `.foo-*`, `:has-slotted` and `:has-slotted()`, `:host-context()`, `:in-range`, `::highlight()`, the media element pseudo-classes (`:playing`, `:paused`, `:seeking`, `:buffering`, `:stalled`, `:muted` and `:volume-locked`) and unknown `::-webkit-*` pseudo-elements, which parse but never match. The class prefix selector, `:has-slotted()` and `:host-context()` are drafts and sit behind `layout.css.class-prefix-selector.enabled`, `layout.css.has-slotted-argument.enabled` and `layout.css.host-context.enabled`. `:host:has()` matches against the host's shadow tree.

Container queries take `scroll-state()` with its `scrollable`, `scrolled`, `snapped` and `stuck` features, and a container query with an unknown feature never matches. The servo build adds the `prefers-reduced-data`, `display-state`, `resizable` and `navigation-controls` media features, and the embedder tells it which font formats and techs `font-format()` and `font-tech()` accept.

The first argument of `var()` can be any value that substitutes to a custom property name, and `ident()` builds an identifier from strings, identifiers and integers. An empty custom property serializes as a single space, as CSS Variables 1 requires. A custom property that substitutes to `revert`, `revert-layer` or `revert-rule` rolls back to the declarations it won over.

The servo build parses `@counter-style` behind `layout.css.counter-style-rule.enabled` and the margin at-rules inside `@page`, and adds `page`, `page-orientation` and the `size` descriptor. Outside `@page`, `size` is a shorthand for `width` and `height`. An `@scope` rule without a prelude uses the parent of the sheet's owner element as its root, and `@import ... scope()` scopes the imported rules. Inside `@keyframes`, `@page` and `@position-try`, declarations follow that rule's restrictions even when the rule is nested in a style rule, and margin rules take the properties that style rules take.

Other additions include `hyphenate-limit-lines`, `ruby-merge`, `ruby-overhang`, `outline-color: auto`, `scroll-snap-type: pair`, `text-align: justify-all`, `text-align-last: match-parent`, the newer `word-break` keywords, `forced-color-adjust: preserve-parent-color`, `column-fill: balance-all` and `url()` in `filter`. `color-mix()` percentages and `steps()` counts are resolved at computed-value time.

### Stylesheets and CSSOM

- The user agent sheets in `crates/chamdom/css` (`user-agent.css`, `servo.css`, `presentational-hints.css`, `quirks-mode.css`, `html-mode.css`) are copied from Servo's `components/layout/stylesheets` and keep an MPL-2.0 header.
- Preferences that Servo leaves off, such as `:has()`, `:nth-child(of)`, container queries, `@page`, `writing-mode`, counters, columns, masks and the fork's properties above, are turned on at start. `zoom` stays off because layout and the geometry APIs do not apply it.
- Author sheets come from `<style>`, `<link rel=stylesheet>` (read through the window's `loadResource` option, or asynchronously through `fetchResource` when it is set), constructable sheets and `adoptedStyleSheets`. A registry gives each sheet a handle, and CSSOM rules are identified by Stylo's `Arc` pointer.
- `@import` rules get an empty child sheet and are queued. Before a style or layout read, JavaScript loads each queued URL through `loadResource`, resolved against the parent import, the `<link>` href or the document URL, and Rust parses the text into the child sheet. Nested imports are queued the same way. Constructed sheets ignore `@import`.
- The list of sheet owners in a document is cached. It is collected again only when the tree changes or a `<style>` or `<link>` element's attributes or text change.
- `CSSStyleDeclaration` gets its camel-cased, webkit-cased and dashed attributes from Stylo's enabled longhands, shorthands and aliases, so the attributes match what `CSS.supports` accepts.

### Resolving styles

- Styles are resolved on demand with Stylo's `resolve_style` and an `UndisplayedStyleCache` per document. The cache is cleared when the tree version, the attribute version or the set of sheets changes, and style preparation is skipped when none of them changed since the last call.
- Element state for pseudo-classes (`:checked`, `:disabled`, `:valid`, `:invalid`, `:read-only`, `:read-write`, `:focus`, `:focus-visible`, `:focus-within`, `:target`, `:modal`, `:popover-open`, `:fullscreen`, `:hover`, `:active`, `:user-valid`, `:user-invalid`, `:placeholder-shown`, `:default`, `:indeterminate`, `:required`, `:optional`, and the paused, buffering and muted states of media elements) is computed in JavaScript and pushed to Rust as Stylo `ElementState` bits.
- `:focus-visible` follows the Selectors 4 heuristics per document: a trusted `keydown` without a modifier key turns it on, focus moved by a trusted `mousedown` turns it off unless the element is editable or a `select`, focus moved by a script keeps the current setting, and `focus({ focusVisible })` sets it.
- `:hover` and `:active` follow the target of trusted pointer events, which only the WPT runner sends. The chain includes flat tree ancestors and the control of a hovered or pressed `label`, and stops at top layer elements.
- Rust adds some state itself. Links get the unvisited bit, and a slot with assigned nodes gets the bit for `:has-slotted`. `:dir()` uses the `LTR` and `RTL` bits, worked out from the `dir` attribute, the parent's direction and, for `dir=auto` and `<bdi>`, the first strong character of the text. For text inputs and `<textarea>`, JavaScript mirrors the current value to Rust so that `dir=auto` can read it. `:heading` uses the heading level bits, which are set for `h1` to `h6`.
- Size container queries read each container's content box size from the last layout. When a layout finds that a `container-type: size` or `inline-size` element changed size, the document's styles are computed again and laid out again until the sizes settle, at most 64 times in a row, stopping early when a size returns to the one from two passes before. `getComputedStyle` on an element inside a size container lays out the document first when the layout is out of date.
- Size containment from `container-type` and `contain: size` is applied, so a container's size in the contained axes does not depend on its content. `container-type` does not make an element the containing block of fixed boxes, following CSSWG issue 10544.
- `scroll-state()` queries read, for each `container-type: scroll-state` element, the directions it can still scroll in, from the last layout and the scroll offsets that JavaScript reports, and the direction of its last relative scroll. `stuck` and `snapped` never match, because sticky positioning and scroll snapping are missing.
- JavaScript computes the state again only after a tree change, a change to an attribute that can affect state (`disabled`, `checked`, `value`, `open` and others), a form state change, a focus change, a modal dialog opening or closing, a `designMode` change or a document URL change.

### Shadow DOM

- Each shadow root has its own Stylo `AuthorStyles`, built from its `<style>` elements and `adoptedStyleSheets` and returned from `TShadowRoot::style_data`. This makes `:host`, `::slotted()` and rules inside the shadow tree apply.
- `::part()` matches through the containing shadow host.
- Rust computes slot assignment by name for `::slotted()` and for layout. Manual assignment (`slotAssignment: 'manual'`) is tracked only in JavaScript.

### Computed values

- `getComputedStyle` reads values with Stylo's `computed_value_to_string`. Shorthands are serialized from a declaration block that holds the resolved values of their longhands, as Gecko does. Logical properties and aliases are first mapped to the physical property for the element's writing mode. Descriptors that are not allowed in style rules, such as those of `@page`, return the empty string, and the list of declarations includes custom properties and leaves out `all`.
- As CSSOM requires, the declarations are empty for elements that are not connected, not in the flat tree (such as unslotted children of a shadow host), or in a frame whose element is not rendered. jsdom computes styles for detached elements from their inline styles, and 4 dom-testing-library tests that check visibility on a detached container rely on that.
- The pseudo-element argument is parsed with Stylo's selector parser, and the pseudo-elements Stylo knows (`::before`, `::after`, `::marker`, `::first-line`, `::column` and others) are computed with `Stylist::lazily_compute_pseudo_element_style`.
- Stylo does not implement `overlay`, so JavaScript answers it from the dialog's modal state.
- `matchMedia` evaluates the query with Stylo against the document's viewport, 1024 by 768 unless the window options say otherwise. Each rendering update checks the `MediaQueryList` objects of the window again and fires `change` at those whose result changed.

## Layout

Layout runs on the first geometry query and is cached until the tree, attributes, text, stylesheets or viewport change. Any of those changes causes a full relayout; a 20,000-row table lays out in about 0.36 s.

### Box tree

- The box tree is built from the flat tree: shadow roots replace their host's children, slots take their assigned nodes, `display: contents` elements are flattened and `display: none` elements are dropped.
- taffy 0.15.0 lays the boxes out through its low-level traits, reading Stylo styles through stylo_taffy 0.3.0-beta.4 without copying them.
- A block container whose in-flow children are all inline-level becomes an inline root laid out by Parley 0.12.0. Mixed content is split into anonymous block boxes, and an inline element that contains block-level descendants is treated as block-level.
- `::before` and `::after` generate boxes from their `content` value. Strings and quotes are rendered, and counters render as 0.
- Atomic inlines (`inline-block` and replaced elements) are Parley inline boxes sized by taffy. An absolutely positioned box inside inline content becomes an out-of-flow box placed at its static position from Parley.
- The conversion from Stylo styles to Parley styles in `layout/text_style.rs` is adapted from Blitz (MIT OR Apache-2.0), and the file keeps Blitz's notice.

### Writing modes

- The vendored stylo_taffy is built with its `writing-mode` feature. Each box records its parent's writing mode, and a box whose writing mode is orthogonal to its parent's is laid out in its own axes.
- Placement, text rectangles, line boxes and the scroll origin are converted back to physical coordinates after layout.
- The initial containing block uses the root element's writing mode, and fixed boxes that leave an orthogonal flow are laid out in their containing block's axes.

### Tables

Before boxes are built, `layout/table.rs` rewrites each table's styles so taffy's grid algorithm can lay it out, as Blitz does.

- The table becomes a grid with one track per column. A column whose single-column cells set a fixed width gets a fixed track; the other columns are auto tracks and share the extra width.
- Rows and row groups become `display: contents`, and cells are grid items placed by row and column with `colspan` and `rowspan`.
- `border-spacing` becomes the grid gap plus zero-width edge tracks, so the spacing sits inside the table and only applies when the table has cells.
- An auto-width table gets `width: fit-content`. Other direct children of a table align to the top of their row.

### Fonts

Only the bundled Ahem font (public domain, CC0) is registered, and every generic family maps to it. System fonts are off, so text has the same size on every machine and every glyph is 1em wide.

### Approximations

- Captions sit in the first grid rows of the table instead of a wrapper box outside it, so tables with captions report a different `offsetWidth` and `offsetHeight` from browsers. Rows and row groups have no boxes, so their `getBoundingClientRect` is empty.
- A container that holds only floats and white space lays them out as block children, so they are real floats. Floats mixed with other inline content are placed as inline boxes.
- Replaced elements use these intrinsic sizes: `<img>` takes its decoded natural size once loaded (keeping the aspect ratio when only `width` or `height` is given), otherwise its `width` and `height` attributes, otherwise 0 by 0; `<canvas>`, `<video>`, `<iframe>`, `<embed>` and `<object>` are 300 by 150; inputs and textareas are sized from `size`, `cols`, `rows` and the font size.

### Geometry APIs

- `getBoundingClientRect`, `getClientRects` (one rectangle per line for inline elements), `getBoxQuads`, `offsetTop`, `offsetLeft`, `offsetWidth`, `offsetHeight`, `offsetParent`, `clientTop`, `clientLeft`, `clientWidth`, `clientHeight`, `scrollWidth`, `scrollHeight`, `elementFromPoint`, `elementsFromPoint`, `checkVisibility` and `document.scrollingElement` read the layout.
- CSS transforms (`transform`, `scale`, `rotate`, `translate` and `transform-origin`) apply to `getBoundingClientRect`, `getClientRects` and `getBoxQuads`. `convertQuadFromNode`, `convertRectFromNode` and `convertPointFromNode` are on `Element`, `Text` and `Document` and return `DOMQuad` and `DOMPoint` objects.
- `scrollWidth` and `scrollHeight` come from the scrollable overflow area of CSS Overflow 3. Zero-area boxes are skipped, the margins of flex and grid items count, and scroll containers add their padding around in-flow content. Sizes are measured from the scroll origin, so right-to-left boxes and reversed flex directions get negative scroll offsets.
- `offsetTop` and `offsetLeft` are measured from the document when the `offsetParent` is a static `body`.
- Hit testing follows the flat tree and finds text nodes. `Document` and `ShadowRoot` have `elementFromPoint` and `elementsFromPoint`; the second returns every box under the point in the paint order of each stacking context: positive `z-index` contexts first, then positioned boxes, in-flow boxes and negative `z-index` contexts. Hit testing ignores transforms.
- `scroll`, `scrollTo`, `scrollBy` and `scrollIntoView` return a `Promise<ScrollResult>`. Smooth scrolling, from the `behavior` option or `scroll-behavior`, advances in rendering updates and fires `scroll` and `scrollend`. `scrollIntoView` aligns along the scroller's writing mode and direction, honors `scroll-margin` and `scroll-padding`, and skips a `body` whose overflow applies to the viewport. Element scroll offsets are kept in JavaScript and shift the client rectangles of descendants; they do not move boxes in Rust. Window scrolling is clamped to the document's extent, which includes absolutely positioned boxes.
- An iframe window first gets a viewport from the iframe's `width` and `height` attributes, 300 by 150 by default. Right after the frame opens, and again whenever the iframe's `style`, `width` or `height` attribute changes, the viewport is set to the iframe's content box in the parent's layout. A change after the frame opened also fires `resize` at the iframe window in the next rendering update. `screen` reports the top-level window's size.
- `innerText` follows the HTML rendered text collection steps with computed `display`, `visibility`, `white-space-collapse` and `text-transform`. Collapsible spaces collapse across inline boundaries and are removed at the start and end of a line, the content of an atomic inline forms its own lines, and table cells and rows other than the last get a tab or a newline. Soft wraps are ignored, and `::first-line` and `::first-letter` are not applied.

## Rendering step

`rendering.ts` runs one rendering update per window. It is scheduled 16 ms after `requestAnimationFrame`, an `observe()` call, a focus change, scrolling, or a DOM mutation while an element is focused or observed. The update runs, in order:

1. animation frame callbacks
2. focus fixup, which blurs a focused element that is no longer rendered
3. `ResizeObserver` delivery by tree depth, reporting the loop error when observations are skipped
4. `IntersectionObserver`, with root bounds from the viewport or the root element's padding box, `rootMargin` and `scrollMargin` in absolute units or %, and thresholds; entries are delivered in a task

Intersection rectangles are not clipped by ancestors' overflow.

`document.timeline` has only `currentTime`, which reports the time of the last rendering update. There are no CSS animations, transitions or Web Animations.

## Results

### WPT

The default WPT run has 9,153 files: the DOM, HTML, shadow DOM and custom elements directories from M1, `css/cssom`, `css/cssom-view`, `css/css-cascade`, `css/css-nesting`, `css/css-variables`, `css/selectors`, `css/css-conditional`, `css/mediaqueries`, `resize-observer`, `intersection-observer` and `html/canvas`, plus the `parsing/` folder of every other CSS spec. Files with variants run once per variant, which makes 9,501 runs. Both engines load the tests from wptserve, as [wpt.md](wpt.md) describes.

| Files                            | chamdom           | jsdom 30.1.3      |
| -------------------------------- | ----------------- | ----------------- |
| All 9,153 files                  | 232,380 / 237,175 | 156,412 / 221,031 |
| The 2,576 CSS and observer files | 50,153 / 51,377   | 28,391 / 47,890   |
| The 1,186 CSS `parsing/` files   | 31,699 / 31,998   | 18,423 / 31,882   |

The subtest totals differ between engines because some tests generate one subtest per supported CSS property.

### Benchmarks

Apple M5 Pro, Node 26.11.1, one library per process, `bench/baseline.ts`.

| Workload                                    | chamdom | happy-dom | jsdom   |
| ------------------------------------------- | ------- | --------- | ------- |
| toggle class + `getComputedStyle` x100      | 0.75 ms | 24.3 ms   | 13.4 ms |
| `getComputedStyle(li).color` for every `li` | 99 µs   | 99 µs     | 171 µs  |
| `getBoundingClientRect` for every button    | ~100 µs | ~2 µs     | ~2 µs   |

happy-dom and jsdom do not lay out, so their `getBoundingClientRect` returns zeros.

## Not done yet

- `:hover` and `:active` do not follow events dispatched from scripts.
- Restyle and relayout are not incremental.
- `position: sticky` is missing; sticky boxes are laid out as static.
- CSS animations, transitions and Web Animations are missing.
- Media elements do not decode, so `:playing`, `:paused` and `:buffering` follow only the paused flag and the network state, and `:seeking` and `:stalled` never match.
