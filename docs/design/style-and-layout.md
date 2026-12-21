# Style and layout

## Context

chamdom computes styles with Stylo and lays out boxes with taffy and Parley. The Rust side lives in `crates/chamdom` (`styling/`, `sheets.rs`, `cssom.rs`, `layout/`), and the JavaScript side in `napi/chamdom/src-js/impl` (`style.ts`, `cssom.ts`, `states.ts`, `geometry.ts`, `rendering.ts`, `animations.ts`). Animations live in `crates/chamdom/src/animation/`.

## Style

Stylo 0.26 (crate `stylo`, library `style`) runs in servo mode. It comes from the `chamdom` branch of [organization/stylo](https://github.com/organization/stylo), a fork of `servo/stylo` that starts from its `main` branch. The workspace `Cargo.toml` patches every Stylo crate to that branch, and `Cargo.lock` pins the commit. `stylo_taffy` is copied into `vendor/stylo_taffy` from its 0.3.0-beta.8 release. Each document gets one `Stylist`, created on its first style query.

The fork adds `:dir()`, `:heading` and `:heading()` to the servo selector parser, and lets the servo build parse `@container`, the `container` shorthand and `@page` when their prefs are on. It also builds the standard properties and values that upstream compiles only for Gecko, such as scroll snapping, column rules, the `break-*` values, motion path, `contain-intrinsic-*`, SVG presentation properties and the ruby `display` types, each behind a `layout.css.*.enabled` pref. It also adds the CSS gap decoration properties, which upstream Stylo does not define: `row-rule-*`, `rule-*`, `*-rule-inset-*`, `*-rule-break`, `*-rule-visibility-items` and `rule-overlap`. `column-rule-color`, `column-rule-style` and `column-rule-width` now take lists with `repeat()`. The width, style and color lists animate discretely. The servo build also evaluates the standard media features that upstream leaves out, such as `color`, `monochrome`, `device-aspect-ratio`, `overflow-block`, `update`, `prefers-reduced-motion`, `forced-colors` and `scripting`. They report what a desktop browser with an sRGB display and no user preferences would. Colors follow the current CSS Color 4 and 5 rules for missing and powerless components, `color-layers()` and the `palette-mix()` value of `font-palette` are parsed, and the servo selector parser accepts the view transition pseudo-elements.

The servo selector parser also takes the class prefix selector `.foo-*`, `:has-slotted` and `:has-slotted()`, `:host-context()`, `:in-range`, `::highlight()`, the media element pseudo-classes (`:playing`, `:paused`, `:seeking`, `:buffering`, `:stalled`, `:muted` and `:volume-locked`) and unknown `::-webkit-*` pseudo-elements, which parse but never match. The class prefix selector, `:has-slotted()` and `:host-context()` are drafts and sit behind `layout.css.class-prefix-selector.enabled`, `layout.css.has-slotted-argument.enabled` and `layout.css.host-context.enabled`. `:host:has()` matches against the host's shadow tree.

Container queries take `scroll-state()` with its `scrollable`, `scrolled`, `snapped` and `stuck` features, and a container query with an unknown feature never matches. The servo build adds the `prefers-reduced-data`, `display-state`, `resizable` and `navigation-controls` media features, and the embedder tells it which font formats and techs `font-format()` and `font-tech()` accept.

The first argument of `var()` can be any value that substitutes to a custom property name, and `ident()` builds an identifier from strings, identifiers and integers. An empty custom property serializes as a single space, as CSS Variables 1 requires. A custom property that substitutes to `revert`, `revert-layer` or `revert-rule` rolls back to the declarations it won over.

The servo build parses `@counter-style` behind `layout.css.counter-style-rule.enabled` and the margin at-rules inside `@page`, and adds `page`, `page-orientation` and the `size` descriptor. Outside `@page`, `size` is a shorthand for `width` and `height`. An `@scope` rule without a prelude uses the parent of the sheet's owner element as its root, and `@import ... scope()` scopes the imported rules. Inside `@keyframes`, `@page` and `@position-try`, declarations follow that rule's restrictions even when the rule is nested in a style rule, and margin rules take the properties that style rules take.

Other additions include `hyphenate-limit-lines`, `ruby-merge`, `ruby-overhang`, `outline-color: auto`, `scroll-snap-type: pair`, `text-align: justify-all`, `text-align-last: match-parent`, the newer `word-break` keywords, `forced-color-adjust: preserve-parent-color`, `column-fill: balance-all` and `url()` in `filter`. `color-mix()` percentages and `steps()` counts are resolved at computed-value time.

The fork also adds interest invokers behind `layout.css.interest-invokers.enabled`: `interest-delay-start`, `interest-delay-end`, the `interest-delay` shorthand, `:interest-source`, `:interest-target` and `::interest-button`. `::permission-icon` parses, and the capability elements (`<geolocation>`, `<usermedia>`, `<camera>`, `<microphone>` and `<install>`) get the restricted styles their spec requires through `TElement::is_capability_element`. It adds the `reading-flow` and `reading-order` properties, the six `mask-border-*` longhands, which `mask` resets, and, in the servo build, makes `line-clamp` a shorthand for `max-lines`, `block-ellipsis` and `continue`. `background-position-x` and `-y` take `x-start`, `x-end`, `y-start` and `y-end`.

For anchor positioning, the servo build resolves `anchor()` and `anchor-size()` and position options, and adds `anchored()` container queries, `container-type: anchored`, `position-anchor: match-parent` and `named-feature(anchor-position-follows-transforms)`. Its `FontMetricsProvider` reports the normal line height.

Smaller additions are `:current` after `::search-text`, `counter()` in the alternative text of `content`, `@historical-forms` and `@swash` in `@font-feature-values`, the `math`, `ui-*` and other new generic font families, `calc()` that mixes angles and percentages in `conic-gradient` color stops, and keyframe selectors with math functions that resolve without an element. A cycle between `revert-rule` and `revert-layer` computes to `unset`. `outline` serializes its width, style and color in that order (CSS UI 4, csswg 7700), and transform function names serialize in lower case (csswg 11556). The servo build parses the SVG `pointer-events` values, such as `visiblePainted`, `fill`, `stroke`, `all` and `bounding-box`. The embedder sets the page's supported color schemes from `<meta name=color-scheme>`. The direct children of a drawable canvas are blockified and forced to `position: static`, and drawable elements get `isolation: isolate`, through `ComputedValueFlags::IS_DRAWABLE_CANVAS` and `StyleAdjuster`.

### Stylesheets and CSSOM

- The user agent sheets in `crates/chamdom/css` (`user-agent.css`, `servo.css`, `presentational-hints.css`, `quirks-mode.css`, `html-mode.css`) are copied from Servo's `components/layout/stylesheets` and keep an MPL-2.0 header. `servo.css` no longer hides every child of `svg`, so SVG children compute their real `display`, and it adds the SVG user agent rules that clip `svg:not(:root)`, `symbol`, `image` and other elements. The focus outline applies only to `:focus-visible`; Servo's outline rules for `a:focus` and focused form controls were removed.
- Preferences that Servo leaves off, such as `:has()`, `:nth-child(of)`, container queries, `@page`, `writing-mode`, counters, columns, masks and the fork's properties above, are turned on at start. `zoom` stays off because layout and the geometry APIs do not apply it.
- Author sheets come from `<style>`, `<link rel=stylesheet>` (read through the window's `loadResource` option, or asynchronously through `fetchResource` when it is set), constructable sheets and `adoptedStyleSheets`. A registry gives each sheet a handle that is never reused. Each sheet numbers its CSSOM rules with ids that are never reused either, so a rule removed by `deleteRule` cannot edit a rule inserted later. A sheet that no element, script object, `@import` rule or adoption holds any more is freed, with its imported sheets.
- `@import` rules get an empty child sheet and are queued. Before a style or layout read, JavaScript loads each queued URL through `loadResource`, resolved against the parent import, the `<link>` href or the document URL, and Rust parses the text into the child sheet. Nested imports are queued the same way. Constructed sheets ignore `@import`.
- As in Chrome and Firefox, an `@import` is not loaded when its URL, without the fragment, matches the URL of an `@import` it is nested in. There is no depth limit.
- The list of sheet owners in a document is cached. It is collected again only when the tree changes or a `<style>` or `<link>` element's attributes or text change.
- `CSSStyleDeclaration` gets its camel-cased, webkit-cased and dashed attributes from Stylo's enabled longhands, shorthands and aliases, so the attributes match what `CSS.supports` accepts.
- A minimal CSS Typed OM covers `CSS.px()` and the other unit functions, `CSSUnitValue`, `CSSKeywordValue`, `attributeStyleMap`, `computedStyleMap()` and `CSSStyleRule.styleMap`. A value that is a single number becomes a `CSSUnitValue`, a single identifier a `CSSKeywordValue`, and anything else a plain `CSSStyleValue`.
- `CSSFontFeatureValuesRule` exposes its blocks as `CSSFontFeatureValuesMap` maplikes, and a change to a value rebuilds the rule in place.
- `CSS.paintWorklet.addModule()` runs the module and checks its `registerPaint` calls. Nothing is painted, and the module cannot import other modules.
- `CSS.highlights` is a `HighlightRegistry` of `Highlight` objects, and `highlightsFromPoint()` reads range geometry from layout.

### Resolving styles

- Styles are resolved on demand with Stylo's `resolve_style` and an `UndisplayedStyleCache` per document. Each document keeps its own change counters for its tree, attributes, text, owners and sheets, so a change in one window or frame does not touch another document's cache. Style preparation is skipped when none of them changed since the last call.
- Restyles are incremental. Before an element's attributes or state change, Rust records a Stylo element snapshot, and Stylo's invalidation map turns the snapshots into restyle hints for the element, its descendants and its later siblings. Inserted subtrees are styled from scratch, and the selector flags recorded during matching decide which siblings an insertion, a removal or an `:empty` change restyles. A `style` attribute change replaces only the style attribute rule. An attribute change also restyles its element when the element has presentational hints or its style reads attributes through `attr()`, and the elements below it that depend on container style queries when the document uses them. Once a layout has styled the whole document, Stylo's traversal visits only the hinted elements and the others keep their computed styles; before that, the hints only drop the cached styles they affect. When a container element restyles, its subtree restyles too, so container queries see the new container. Stylesheet, media, viewport and font changes, changes to `dir`, `lang`, `slot` or `part`, documents with `:has()` rules, any document while a shadow root exists anywhere in the process (the check counts the shadow roots of the whole node store, not of one document), and size container passes in layout still restyle the whole document.
- Element state for pseudo-classes (`:checked`, `:disabled`, `:valid`, `:invalid`, `:read-only`, `:read-write`, `:focus`, `:focus-visible`, `:focus-within`, `:target`, `:modal`, `:popover-open`, `:fullscreen`, `:hover`, `:active`, `:user-valid`, `:user-invalid`, `:placeholder-shown`, `:default`, `:indeterminate`, `:required`, `:optional`, `:open`, `:interest-source`, `:interest-target`, and the playing, paused, seeking, buffering and muted states of media elements) is computed in JavaScript and pushed to Rust as Stylo `ElementState` bits. `:buffering` matches a playing media element that is still loading with a `readyState` of at most `HAVE_CURRENT_DATA`, and `:stalled` never matches. Every bit that Servo matches is taken, so the bit that marks elements whose state JavaScript has pushed reuses the Gecko-only `DRAGOVER` bit.
- `:focus-visible` follows the Selectors 4 heuristics per document: a trusted `keydown` without a modifier key turns it on, focus moved by a trusted `mousedown` turns it off unless the element is editable or a `select`, focus moved by a script keeps the current setting, and `focus({ focusVisible })` sets it.
- `:hover` and `:active` follow the target of trusted pointer events, which only the WPT runner sends. The chain includes flat tree ancestors and the control of a hovered or pressed `label`, and stops at top layer elements.
- Rust adds some state itself. Links get the unvisited bit, and a slot with assigned nodes gets the bit for `:has-slotted`. `:dir()` uses the `LTR` and `RTL` bits, worked out from the `dir` attribute, the parent's direction and, for `dir=auto` and `<bdi>`, the first strong character of the text. For text inputs and `<textarea>`, JavaScript mirrors the current value to Rust so that `dir=auto` can read it. `:heading` uses the heading level bits, which are set for `h1` to `h6`.
- Size container queries read each container's content box size from the last layout. When a layout finds that a `container-type: size` or `inline-size` element changed size, the document's styles are computed again and laid out again until the sizes settle, at most 64 times in a row, stopping early when a size returns to the one from two passes before. `getComputedStyle` on an element inside a size container lays out the document first when the layout is out of date.
- Size containment from `container-type` and `contain: size` is applied, so a container's size in the contained axes does not depend on its content. `container-type` does not make an element the containing block of fixed boxes, following CSSWG issue 10544.
- `scroll-state()` queries read, for each `container-type: scroll-state` element, the directions it can still scroll in, from the last layout and the scroll offsets that JavaScript reports, and the direction of its last relative scroll. `stuck` follows the offset of a sticky box, and `snapped` matches when the container's scroll position equals the snap position of the element.
- JavaScript computes the state again only after a tree change, a change to an attribute that can affect state (`disabled`, `checked`, `value`, `open` and others), a form state change, a focus change, a modal dialog opening or closing, a `designMode` change or a document URL change.

### Shadow DOM

- Each shadow root has its own Stylo `AuthorStyles`, built from its `<style>` elements and `adoptedStyleSheets` and returned from `TShadowRoot::style_data`. This makes `:host`, `::slotted()` and rules inside the shadow tree apply.
- `::part()` matches through the containing shadow host.
- Rust computes slot assignment by name for `::slotted()` and for layout, and reads manual assignments (`slotAssignment: 'manual'`) from JavaScript, so manually assigned nodes are styled and laid out.

### Computed values

- `getComputedStyle` reads values with Stylo's `computed_value_to_string`. Shorthands are serialized from a declaration block that holds the resolved values of their longhands, as Gecko does. Logical properties and aliases are first mapped to the physical property for the element's writing mode. Descriptors that are not allowed in style rules, such as those of `@page`, return the empty string, and the list of declarations includes custom properties and leaves out `all`.
- As CSSOM requires, the declarations are empty for elements that are not connected, not in the flat tree (such as unslotted children of a shadow host), in a frame whose element is not rendered, or in a document without a browsing context. jsdom computes styles for detached elements from their inline styles, and 4 dom-testing-library tests that check visibility on a detached container rely on that.
- The pseudo-element argument is parsed with Stylo's selector parser, and the pseudo-elements Stylo knows (`::before`, `::after`, `::marker`, `::first-line`, `::column` and others) are computed with `Stylist::lazily_compute_pseudo_element_style`.
- Stylo does not implement `overlay`, so JavaScript answers it from the dialog's modal state.
- `matchMedia` evaluates the query with Stylo against the document's viewport, 1024 by 768 unless the window options say otherwise.

### Customizable select

- When a connected `select` computes `appearance: base-select`, JavaScript attaches a closed user agent shadow root with a button slot, a fallback text `div` and a popover `div` with `pseudo="picker(select)"` that holds a slot. Rust tells Stylo that this `div` implements `::picker(select)`, so author rules apply to it.
- The first `button` child is assigned to the button slot and the other children to the picker slot.
- The base appearance rules are in `servo.css` inside `@appearance-base`, which Stylo applies only to `base-select` selects and their descendants.
- The picker opens as an auto popover in the top layer, and the `select` matches `:open` while it is open. Anchor positioning places it with its user agent `position-area`, below the `select` or above it when there is more room there.
- Keyboard and mouse handling follows Chromium. A native `select` stays a replaced element, and a list box is `size` rows tall. Each rendering update checks the `MediaQueryList` objects of the window again and fires `change` at those whose result changed.

## Layout

Layout runs on the first geometry query and is cached until the document's tree, attributes, text, stylesheets or viewport change. A 20,000-row table lays out from scratch in about 0.36 s. A change in animation state counts as an attribute change of the animated element's document, so while an animation runs that document is restyled and laid out again every frame. The keyframe values of each effect are cached against the element's base style.

Relayout keeps the previous layout and rebuilds only the boxes that changed:

- Each rendered element has a signature: its flat tree children with their text, its replaced size and attributes, and whether it is in the top layer. Its style is compared with the previous one through Stylo's `ServoRestyleDamage::compute_style_difference`, plus writing mode and zoom. A style that is the same `Arc` as before, which incremental restyle keeps for untouched elements, compares by pointer.
- A changed element is rebuilt from its nearest ancestor whose box can be rebuilt on its own: an element with its own box and its own style, not a table, a caption or the root, whose display, position, float and replaced status did not change. The rebuilt box keeps its index, and unchanged child elements keep their boxes, so their shaped text and taffy caches survive. Taffy's caches are cleared on the rebuilt boxes and all their ancestors.
- A change that only needs repainting, such as `color`, swaps the box styles and lays nothing out.
- Each box keeps the width and inline box sizes of its last final layout, so a later measurement at another width does not leave its text broken at the measuring width.
- Scrollable overflow, the extent, sticky boxes, size containers and their sizes and scroll states are recomputed after every layout.
- Font, font set and viewport changes, anchor-positioned boxes, drawable canvases and changes that rebuild the root box still lay out the whole document. When a float is present, every taffy cache is cleared after a rebuild, because cached children would not register their floats again.

### Box tree

- The box tree is built from the flat tree: shadow roots replace their host's children, slots take their assigned nodes, `display: contents` elements are flattened and `display: none` elements are dropped.
- taffy lays the boxes out through its low-level traits, reading Stylo styles through stylo_taffy 0.3.0-beta.8 without copying them. taffy 0.17.0 is copied into `vendor/taffy` with three changes: `Contain::FORMATTING_CONTEXT` lets size and inline-size containers establish an independent formatting context, which the vendored stylo_taffy sets, and two hooks on the containing block give anchor positioning the anchor center and the overflow limit. The vendored stylo_taffy also maps `anchor-center` to `center`, `flow-start` and `flow-end` to `flex-start` and `flex-end`, and anchor functions that reach it to the initial value, and it does not make size containers the containing block of fixed boxes.
- A block container whose in-flow children are all inline-level becomes an inline root laid out by Parley 0.14.0. Mixed content is split into anonymous block boxes, and an inline element that contains block-level descendants is treated as block-level.
- `::before` and `::after` generate boxes from their `content` value. Strings and quotes are rendered, and counters render as 0.
- Atomic inlines (`inline-block` and replaced elements) are Parley inline boxes sized by taffy. An absolutely positioned box inside inline content gets its static position from Parley's caret position at its place in the text, on the line's baseline, and absolutely or fixed positioned boxes inside an atomic inline are laid out by that inline.
- `::interest-button` generates a box right after its invoker.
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

System fonts are enabled by default, and `fontique` finds them through CoreText, fontconfig or DirectWrite. Generic families follow the system defaults. The Ahem font is always registered as `Ahem`.

The `fonts` window option accepts `{ system?, faces?, generic? }`:

- `system` defaults to true.
- `faces` lists font file paths, and family names are read from the files. Missing files cause `createWindow` to throw a `TypeError`.
- `generic` maps CSS generic family names to lists of family names. Fonts from this option take precedence over system defaults.

When system fonts are off, a generic family without an explicit mapping falls through to `sans-serif`, and a `sans-serif` family without a matching font falls back to Ahem. This fallback also applies under WASI and on Linux systems without fontconfig, which is loaded with `dlopen`.

Each distinct `fonts` value gets its own font collection per JavaScript thread, built on first text use when font files are read into memory. Frames and opened windows inherit their parent's collection, and collections are not freed. A document with loaded faces in `document.fonts` (from `@font-face` rules or `add()`) gets its own collection with those faces added, freed when the document is released. Scanning system fonts runs once per process and takes about 70 to 130 ms on the first window on macOS.

`ex`, `ch`, `cap`, `ic`, `lh` and their root variants come from the first available font through skrifa. `line-height: normal` resolves to the font's ascent, descent and line gap, using `normal_line_height` in the Stylo fork's `FontMetricsProvider`. Loading a web font restyles the document. The tops and bottoms of text rectangles are rounded as Parley rounds line metrics.

The `@chamdom/fonts-liberation` package (`packages/fonts-liberation`, not published) contains Liberation 2.1.5 (SIL OFL 1.1): Sans, Serif and Mono in four styles, metric-compatible with Arial, Times New Roman and Courier New. Passing this package as `fonts` maps `sans-serif`, `serif`, `monospace`, `system-ui` and `ui-sans-serif`/`ui-serif`/`ui-monospace` to them. It consists of 4.2 MB of TTF files (2.4 MB packed). The WPT runner passes this package with `system: false`, matching the WPT Docker environment.

Approximations: form control sizes and `vertical-align` percentages still treat `line-height: normal` as 1.2em, and inputs are sized at 0.55em per character. Liberation lacks CJK glyphs; with Liberation only and system fonts off, CJK characters draw as missing-glyph boxes 0.75em wide, and `ic` falls back to 1em.

### Approximations

- A table wrapper box holds the caption and the grid, so the `client*` and `offset*` values of a table include its caption and not its border. In the collapsing border model the grid takes half of the table border. Rows and row groups have no boxes, so their `getBoundingClientRect` is empty.
- A container that holds only floats and white space lays them out as block children, so they are real floats, and so are floats with only white space between block siblings. Floats mixed with other inline content are placed as inline boxes.
- The `width` and `height` attributes of `img`, `iframe`, `embed`, `object`, `video` and `input type=image` are presentational hints for the CSS `width` and `height`.
- Replaced elements use these intrinsic sizes: `<img>` takes its decoded natural size once loaded and keeps its aspect ratio, otherwise 0 by 0; an outer `<svg>` takes its aspect ratio from `viewBox`; `<canvas>` and `<iframe>` are 300 by 150; `<video>` takes its media's size when it is known, otherwise 300 by 150; `<audio>` is 300 by 54; `<embed>` and `<object>` take the size of their subdocument's image when there is one, an `<embed>` that shows nothing is 0 by 0 and an `<object>` that shows its fallback content lays out its children; capability elements are fixed-size replaced boxes that do not render their children; inputs and textareas are sized from `size`, `cols`, `rows` and the font size.
- An empty inline box or a `br` gets its position on the line from a zero-width marker character.
- For SVG elements inside an outer `<svg>`, text is 1em per character, `textPath` runs straight from the first point of its path, and content inside `foreignObject` is not laid out.

### Anchor positioning

Stylo preserves `anchor()` and `anchor-size()` in computed values. The layout engine implements Stylo's `AnchorResolver` trait, and Stylo's `resolve_anchor_functions` replaces anchor functions in insets, margins and sizes (including inside `calc()`) with lengths or their fallbacks. When an anchor function has no fallback, the property computes to unset. Boxes that are not absolutely positioned receive their fallbacks when computed values are constructed. The servo build also uses `Stylist::resolve_position_try` for position options.

After the initial layout pass, `crates/chamdom/src/layout/anchor.rs` re-lays out every anchored, absolutely positioned box using taffy's `compute_oof_layout_for_area`, processing inner containing blocks first.

- Anchor resolution follows the specification rules for acceptable anchor elements, `anchor-scope` and tree-scoped name matching, preferring ancestor anchors.
- Implicit anchors are supported for invokers of popovers and interest targets (reported by JavaScript via `setImplicitAnchor`), the parent `select` of a customizable select picker, and the originating element of a pseudo-element.
- `position-area` constructs the 3x3 positioning grid and its default alignment. `anchor-center` alignment works through taffy hooks for the anchor center and overflow limit, with `stylo_taffy` mapping `anchor-center` to `center`.
- `position-try-fallbacks`, `position-try-order` and `@position-try` evaluate options and apply the first option that fits. The selected option is recorded in each rendering update after scroll offsets are clamped.
- Stored scroll offsets and scroll compensation for the default anchor apply when geometry APIs query the layout. Anchors' transforms are included, supporting `named-feature(anchor-position-follows-transforms)`. Within a scroll container, layout uses the scrollable containing block.
- `anchored()` container queries and `container-type: anchored` from Level 2 of the spec work, and so does `position-anchor: match-parent`.
- In `getComputedStyle`, insets, `width`, `height` and margins return used pixel values from layout, including for `::before` and `::after`. Other properties and `computedStyleMap` return the computed value with anchor functions replaced by lengths or their fallback values.
- The customizable select picker uses its user agent `position-area` and fallbacks without special-case placement code, and `max-block-size: stretch` applies to it.
- Top layer boxes use the initial containing block.

Not done: multicolumn fragments, inline elements acting as anchors or containing blocks, viewport scrolling in right-to-left and vertical documents, scroll compensation during hit testing, and `position-visibility` (which computes but does not hide boxes).

Along with anchor positioning, collapsed margins are handled for boxes with opposing block flows, and `position: relative` is supported on atomic inlines and inline elements.

### Geometry APIs

- `getBoundingClientRect`, `getClientRects` (one rectangle per line for inline elements), `getBoxQuads`, `offsetTop`, `offsetLeft`, `offsetWidth`, `offsetHeight`, `offsetParent`, `clientTop`, `clientLeft`, `clientWidth`, `clientHeight`, `scrollWidth`, `scrollHeight`, `elementFromPoint`, `elementsFromPoint`, `checkVisibility` and `document.scrollingElement` read the layout. `HTMLElement.scrollParent` is an attribute, as the CSSOM View IDL defines it.
- CSS transforms (`transform`, `scale`, `rotate`, `translate` and `transform-origin`) apply to `getBoundingClientRect`, `getClientRects` and `getBoxQuads`. `convertQuadFromNode`, `convertRectFromNode` and `convertPointFromNode` are on `Element`, `Text` and `Document` and return `DOMQuad` and `DOMPoint` objects.
- `scrollWidth` and `scrollHeight` come from the scrollable overflow area of CSS Overflow 3. Zero-area boxes are skipped, the margins of flex and grid items count, and scroll containers add their padding around in-flow content. Sizes are measured from the scroll origin, so right-to-left boxes and reversed flex directions get negative scroll offsets.
- `offsetTop` and `offsetLeft` are measured from the document when the `offsetParent` is a static `body`.
- After layout, sticky boxes move with the current scroll position, within the scrollable overflow area when their scroll container is their parent, and the geometry APIs report the moved position.
- Scroll snapping snaps the destination of programmatic scrolls. A user scroll gesture from the WPT test driver snaps when it ends, and every rendering update snaps the viewport again.
- SVG elements inside an outer `<svg>` get a bounding box and a transform matrix, which the geometry APIs, hit testing (with `pointer-events`), `IntersectionObserver` and `ResizeObserver` use. SVG presentation attributes (`fill`, `stroke`, `x`, `y`, `width`, `cx`, `r`, `d` and others) are presentational hints and accept unitless lengths.
- Hit testing follows the flat tree and finds text nodes. `Document` and `ShadowRoot` have `elementFromPoint` and `elementsFromPoint`; the second returns every box under the point in the paint order of each stacking context: positive `z-index` contexts first, then positioned boxes, in-flow boxes and negative `z-index` contexts. Hit testing applies CSS transforms, including 3D ones, in reverse to find the point, applies the scroll offsets of scroll containers and the offsets of sticky boxes, takes fixed boxes in viewport coordinates, and skips content clipped by overflow and points outside border radii. Inside a positioned box without `z-index`, stacking contexts take part in the order of the outer stacking context. `elementsFromPoint` drops an element only when it repeats the one just before it.
- `caretPositionFromPoint` and `caretRangeFromPoint` find positions in text, including inside the values of `input` and `textarea`.
- `MouseEvent.pageX` and `pageY` add the window's scroll offset to the client coordinates. During dispatch, `offsetX` and `offsetY` are relative to the padding edge of the target, or of the root `svg` for SVG content; otherwise they equal `pageX` and `pageY`.
- `scroll`, `scrollTo`, `scrollBy` and `scrollIntoView` return a `Promise<ScrollResult>`. Smooth scrolling, from the `behavior` option or `scroll-behavior`, advances in rendering updates and fires `scroll` and `scrollend`. `scrollIntoView` follows the containing block chain into same-origin parent frames, takes the `container` option, aligns along the scroller's writing mode and direction, honors `scroll-margin` and `scroll-padding`, and skips a `body` whose overflow applies to the viewport. Element scroll offsets are kept in JavaScript and shift the client rectangles of descendants; they do not move boxes in Rust. Window scrolling is clamped to the document's extent, which includes absolutely positioned boxes. Each rendering update clamps the scroll offsets of elements whose content shrank, firing `scroll` and `scrollend`. A smooth scroll that another one overtakes ends with a single `scrollend`, a removed scroller stops scrolling without events, and closing a window settles its scroll promises. The scroll size of `input` and `textarea` includes their text. Trusted arrow, Page Up, Page Down, Space, Home and End key presses scroll the nearest scroll container of the key event's target, or the viewport.
- A scroll container that the user can scroll and that holds no keyboard-focusable content can be focused with `focus()` and Tab, but not by clicking, and its `tabIndex` stays -1. `focus()` without `preventScroll` scrolls the element to the center, and sequential navigation scrolls only when the element is out of view.
- An iframe window first gets a viewport from the iframe's `width` and `height` attributes, 300 by 150 by default. Right after the frame opens, and again whenever the iframe's `style`, `width` or `height` attribute changes, the viewport is set to the iframe's content box in the parent's layout. A change after the frame opened also fires `resize` at the iframe window in the next rendering update. `screen` reports the top-level window's size.
- `innerText` follows the HTML rendered text collection steps with computed `display`, `visibility`, `white-space-collapse` and `text-transform`. Collapsible spaces collapse across inline boundaries and are removed at the start and end of a line, the content of an atomic inline forms its own lines, and table cells and rows other than the last get a tab or a newline. Soft wraps are ignored, and `::first-line` and `::first-letter` are not applied.

## Rendering step

`rendering.ts` runs one rendering update per window. It is scheduled 16 ms after `requestAnimationFrame`, an `observe()` call, a focus change, scrolling, or a DOM mutation while an element is focused or observed, a lazy image waits, a drawable canvas exists or an animation may run. The update runs, in order:

1. pending autofocus candidates in top-level windows; a document whose rendering is blocked waits for the next update
2. `resize` at the window when its viewport changed
3. pending `scroll` and `scrollend` events
4. `change` events at `MediaQueryList` objects
5. the timeline advances, animations update and their events are sent
6. the Fullscreen steps
7. `change` events at the lists from `matchContainer()`
8. animation frame callbacks
9. customizable select pickers update, element states are synced, and focus fixup blurs a focused element that is no longer focusable
10. the viewport snaps to its snap position again
11. `ResizeObserver` delivery by tree depth, reporting the loop error when observations are skipped
12. `IntersectionObserver`, with root bounds from the viewport or the root element's padding box, `rootMargin` and `scrollMargin` in absolute units or %, and thresholds; entries are delivered in a task
13. placeholder canvases take the frames of their `OffscreenCanvas`, and drawable canvases get their `paint` events
14. lazy images that became visible start loading
15. `first-paint` and `first-contentful-paint` entries are recorded

Intersection rectangles are not clipped by ancestors' overflow.

## Animations

- Animation values are computed in Rust. Each time an element's style is computed, its computed `animation-*` and `transition-*` values create, update or cancel its CSS animations and CSS transitions.
- The current value of every animation enters Stylo's cascade at the animation and transition levels, so `getComputedStyle` and layout see animated values. Keyframe values are recomputed over the element's style on each pass, resolving `var()`, container units and `revert`.
- A transition starts from the style of the previous style change, or from `@starting-style`. The before-change style is the previous base style with animation values at the current time reapplied. The after-change style inherits the parent's after-change style. A CSS transition's timing function becomes the effect's easing.
- Replaced animations are removed, dispatching a `remove` event and supporting `persist()` and `replaceState`. `commitStyles()` covers the inclusive active interval and includes removed animations.
- `iterationComposite: accumulate` is supported.
- `CSSAnimation.getKeyframes()` returns the computed `@keyframes` values, merging keyframes that share an offset, easing and composite mode, and filling in missing 0% and 100% keyframes.
- Scroll-driven animations are implemented in `impl/scroll-timelines.ts`. `ScrollTimeline` and `ViewTimeline` (with `subject`, `inset`, `startOffset` and `endOffset`) snapshot progress during each rendering update from current scroll offsets and layout, passing that state to Rust.
- Progress-based timing from Web Animations 2 includes `CSSNumberish` times as percent `CSSUnitValue` objects, normalized timing, intrinsic iteration durations, auto-aligned start times, `rangeStart`, `rangeEnd`, `overallProgress` and `timeline.duration`.
- CSS scroll timeline properties are supported: `animation-timeline` (`auto`, `none`, timeline names, `scroll()` and `view()`), `scroll-timeline-*`, `view-timeline-*`, `timeline-scope`, `animation-range-*`, and timeline offsets in keyframes. Named timelines resolve by searching ancestors first, then selecting the last declared timeline in tree order within the nearest scope.
- The Web Animations API is implemented in JavaScript: `Animation`, `KeyframeEffect`, `CSSAnimation`, `CSSTransition`, `Element.animate()`, `getAnimations()`, the timing procedures and `commitStyles()`. `document.timeline` advances in each rendering update, which also runs pending play and pause tasks and dispatches animation events.
- Animation events fire after a microtask checkpoint, ordered by scheduled time, with playback events dispatched before CSS events, followed by composite order. In Node, which cannot drain microtasks mid-task, this checkpoint is emulated by chaining 64 microtasks in documents that run animations.
- Documents containing `@keyframes`, `animation` or `transition` declarations in their sheets, or mentioning them in `style` attributes, schedule a rendering update after DOM changes. It restyles the changed elements and computes the styles of animated elements and their descendants again.
- Approximations: the first style computation of an element counts as its style change, a running animation restyles and lays out the whole document on every frame, `animation-trigger` is not implemented, sticky and SVG view timeline subjects are unsupported, and timeline name scoping inside shadow trees or timelines declared on pseudo-elements are not supported.

## Results

### WPT

The default WPT run has 9,501 files: the DOM, HTML, shadow DOM and custom elements directories from M1, `css/cssom`, `css/cssom-view`, `css/css-cascade`, `css/css-nesting`, `css/css-variables`, `css/selectors`, `css/css-conditional`, `css/mediaqueries`, `resize-observer`, `intersection-observer` and `html/canvas`, plus the `parsing/` folder of every other CSS spec. Files with variants run once per variant, which makes 9,501 runs. Both engines load the tests from wptserve, as [wpt.md](wpt.md) describes.

| Files                            | chamdom           | jsdom 30.1.3      |
| -------------------------------- | ----------------- | ----------------- |
| All 9,501 files                  | 235,573 / 237,311 | 156,412 / 221,031 |
| The 2,576 CSS and observer files | 51,005 / 51,445   | 28,391 / 47,890   |
| The 1,186 CSS `parsing/` files   | 31,850 / 32,010   | 18,423 / 31,882   |

The subtest totals differ between engines because some tests generate one subtest per supported CSS property. chamdom runs in an 800 by 600 window, as wptrunner does, with the Liberation fonts and system fonts off; the jsdom column was measured earlier with jsdom's default 1024 by 768.

These folders are checked out but not in the default run:

| Folder                    | chamdom         |
| ------------------------- | --------------- |
| `web-animations`          | 4,014 / 4,129   |
| `css/css-animations`      | 1,279 / 1,326   |
| `css/css-transitions`     | 3,063 / 3,234   |
| `scroll-animations`       | 1,277 / 2,117   |
| `css/css-anchor-position` | 13,483 / 13,556 |

Most of the remaining `scroll-animations` failures are the `animation-trigger` tests.

### Benchmarks

Apple M5 Pro, Node 26.15.0, release build, one workload per process, `bench/baseline.ts`, median of 3 runs, recorded on 2026-12-17. All workloads are in `docs/benchmarks/baseline.md`.

| Workload                                    | chamdom  | happy-dom | jsdom    |
| ------------------------------------------- | -------- | --------- | -------- |
| toggle class + `getComputedStyle` x100      | 755 µs   | 19.69 ms  | 9.48 ms  |
| `getComputedStyle(li).color` for every `li` | 147 µs   | 105 µs    | 140 µs   |
| `getBoundingClientRect` for every button    | 185 µs   | 1.22 µs   | 1.41 µs  |
| set paragraph text + `offsetHeight` x100    | 13.57 ms | 140 µs    | 319 µs   |
| `style.cssText` write + read x1000          | 1.34 ms  | 10.14 ms  | 20.28 ms |

happy-dom and jsdom do not lay out, so their `getBoundingClientRect` and `offsetHeight` return zeros.

## Not done yet

- `:hover` and `:active` do not follow events dispatched from scripts.
- A running animation restyles the whole document every frame, and relayout falls back to a full layout in the cases listed under Layout.
- The animation approximations above remain, and `animation-trigger` is missing.
- Anchor positioning does not handle multicolumn fragments, inline anchors or inline containing blocks, or viewport scrolling in right-to-left and vertical documents. Hit testing ignores the scroll compensation of anchored boxes, and `position-visibility` does not hide boxes.
- Custom highlights are registered but not painted.
