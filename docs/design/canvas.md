# Canvas

## Context

chamdom implements the 2D canvas context in Rust and renders it with vello_cpu. The Rust side lives in `crates/chamdom/src/canvas` (`mod.rs` for contexts, state and drawing, `path.rs`, `color.rs`, `text.rs`, `image.rs`, `svg.rs`) and `napi/chamdom/src/canvas.rs`. The JavaScript side lives in `napi/chamdom/src-js/impl`: `canvas.ts` (`HTMLCanvasElement`, `CanvasRenderingContext2D`, `OffscreenCanvas`, `Path2D`, `CanvasGradient`, `CanvasPattern`, `ImageData`, `ImageBitmap`, `createImageBitmap`, `TextMetrics`), `image.ts` (`HTMLImageElement` loading), `fonts.ts` (`FontFace`, `FontFaceSet`, `document.fonts`), `matrix.ts` (`DOMMatrix`, `DOMPoint`), `fetch.ts` (a subset of `fetch` and `Response`), `drawable.ts` (HTML-in-canvas) and `media.ts`, `text-tracks.ts` and `webvtt.ts` (media elements). The element painter for HTML-in-canvas is `crates/chamdom/src/layout/paint.rs`, and the media header reader is `crates/chamdom/src/media.rs`.

| Crate      | Version                               | Use                                                  |
| ---------- | ------------------------------------- | ---------------------------------------------------- |
| vello_cpu  | 0.5.0 (`std`, `text`, `f32_pipeline`) | Rasterization, vendored with changes (see below)     |
| parley     | 0.14.0                                | Text shaping, with the font context that layout uses |
| skrifa     | 0.50.0                                | Glyph bounds for `measureText`                       |
| zune-png   | 0.5.3                                 | PNG decoding and the PNG encoder behind `toDataURL`  |
| zune-jpeg  | 0.5.17                                | JPEG decoding                                        |
| gif        | 0.14.2                                | GIF decoding, first frame only                       |
| image-webp | 0.2.5                                 | WebP decoding                                        |

## Bitmap and rendering

- Each context owns a premultiplied RGBA8 `Pixmap`. `getImageData` unpremultiplies with rounding and `putImageData` premultiplies.
- A context created with `colorType: "float16"` owns a buffer of premultiplied f32 pixels instead, and vello_cpu renders into it directly. Solid and gradient colors keep components outside [0, 1], images drawn into it are converted and sampled in f32, and snapshots, `ImageBitmap`s and PNGs made from it keep the f32 values.
- Drawing commands go into one vello_cpu `RenderContext` and are rasterized only when pixels are needed: `getImageData`, `putImageData`, `toDataURL`, `toBlob`, `convertToBlob`, and when the canvas is the source of `drawImage`, `createPattern` or `createImageBitmap`.
- A batch that only uses `source-over` is rasterized onto the existing bitmap. Other composite operations need the existing pixels in the scene, so the context first flushes the pending `source-over` batch, then starts a scene whose first command draws the current bitmap as an image, and rasterizes that scene into a cleared target.
- A draw with a clip, a `globalAlpha` below 1 or a composite operation other than `source-over` is wrapped in one vello layer that carries the blend mode, the alpha and the clip. A single clip path becomes the layer's clip path. Several clip paths are rasterized into an alpha mask once per clip state and passed as the layer mask.
- `clearRect` draws the rectangle with `destination-out` inside the clip.
- `filter` accepts any value the CSS `filter` property accepts and ignores empty strings and CSS-wide keywords. The function list is compiled into a chain of SVG filter primitives as Filter Effects defines them: `blur()` and `drop-shadow()` as themselves, `grayscale()`, `sepia()`, `saturate()` and `hue-rotate()` as color matrices, and `invert()`, `opacity()`, `brightness()` and `contrast()` as component transfer functions. The chain wraps each drawing in a vello filter layer with an identity transform, inside the shadow and compositing layers. A list with `url()` draws without a filter.
- `filter` also takes a `CanvasFilter` built from primitive dictionaries (`gaussianBlur`, `dropShadow`, `colorMatrix`, `componentTransfer`, `convolveMatrix`, `turbulence`), and the getter returns the object that was set. `turbulence` is accepted but not drawn, a blur with different x and y deviations uses the larger one, and a convolution matrix that is not square is ignored.
- `beginLayer()` saves the state, resets `globalAlpha`, `globalCompositeOperation`, the shadow and the filter, and draws into a new transparent layer. `endLayer()` restores the state and composites the layer with the restored alpha, composite operation, shadow, clip and filter, plus the filter passed to `beginLayer()`. Reading pixels or taking a snapshot while a layer is open throws `InvalidStateError`.
- Shadows use vello's `DropShadowOnly` filter in a layer pushed with an identity transform, so `shadowOffsetX`, `shadowOffsetY` and `shadowBlur` (a standard deviation of `shadowBlur / 2`) are in canvas pixels and ignore the current transform. The shadow layer is composited before the shape with the same composite operation, alpha and clip. As in Skia, the shadow's standard deviation is capped at 128 and a `blur()` filter's at 532, and a dash pattern that would produce more than 1,000,000 dashes strokes the path solid.

## Paths and transforms

- Points are transformed by the current transform when they are added, so the context path is stored in canvas pixels. `Path2D` objects are stored untransformed and transformed when they are filled, stroked or used as a clip. Path data in `Path2D` strings and SVG images is parsed like Blink: a number whose exponent is above 38 or whose value is outside the `float` range ends the path at that point. Arcs are flattened with a tolerance that grows with the radius, so a huge arc costs a bounded number of curves.
- Fills draw the device-space path with an identity transform and give the paint the current transform. Strokes map the path back through the inverse transform and stroke it with the current transform, so line width and dashes are in user units. Nothing is stroked when the transform cannot be inverted.
- `arc`, `ellipse`, `arcTo` and `roundRect` follow the HTML spec's argument checks and build kurbo arcs as cubic curves. `isPointInPath` counts points on the edge as inside. An arc whose angles differ by a whole multiple of 2π against its direction draws a full turn.

## Styles

- Colors are parsed with Stylo's `Color::parse_and_compute`. `currentcolor` resolves to the computed color of the canvas element, and to black when there is no connected element, as with offscreen canvases and gradient stops.
- Colors are stored as 8-bit RGBA and serialized as `#rrggbb` when opaque and as `rgba()` otherwise. The alpha is written with two decimals when that rounds back to the same 8-bit value, and with three otherwise.
- Gradients use peniko gradients with pad extend, and stops are interpolated in unpremultiplied space as the canvas spec requires. A conic gradient is a sweep from 0 to 2π rotated through the paint transform, because vello does not wrap sweep angles.
- Patterns are image paints with repeat or pad extend. For `no-repeat`, `repeat-x` and `repeat-y`, the draw is clipped to the image along the axes that do not repeat.

## Color spaces

- Canvas contexts, `ImageData` and decoded images carry a color profile, implemented in `crates/chamdom/src/canvas/profile.rs`.
- A decoded image takes its profile from the PNG `cICP` chunk (checked first), the PNG `iCCP` chunk, JPEG and WebP ICC data, or the PNG sRGB default.
- `getContext` reads `colorSpace` (`"srgb"` or `"display-p3"`) and its other options in dictionary order, also when it returns the context that already exists.
- Conversions between color spaces go through XYZ D50 as CSS Color 4 describes. They apply to `drawImage`, patterns, `putImageData`, and `getImageData` with a `colorSpace` argument.
- CSS colors are converted into the canvas color space, and `fillStyle` and `strokeStyle` serialize them the HTML-compatible way.
- PNGs from `toDataURL` and `toBlob` carry a `cICP` chunk for the canvas color space.
- `ImageData` with `pixelFormat: "rgba-float16"` stores a `Float16Array`. `getImageData`, `putImageData`, `createImageData` and `createImageBitmap` convert between pixel formats and color spaces with the extended transfer functions, and float16 canvases encode as 16-bit PNGs. `getContextAttributes` reports `colorType` and `toneMapping`.
- EXIF orientation is applied when JPEG and PNG images are decoded.
- As in Chrome, an image's natural size comes from its header and its pixels are decoded the first time they are drawn. An image whose width × height × 4 bytes would overflow a 32-bit integer, or a PNG wider or taller than 1,000,000 pixels, is broken. Pixels are decoded up to 65535 pixels on a side (the renderer's limit), a 16-bit PNG keeps float pixels while width × height × 8 bytes fits in a 32-bit integer, and SVG images are rasterized at their intrinsic size up to 16384 pixels on a side. PNG text chunks are never inflated and an `iCCP` profile is read when it inflates to at most 64 MiB, as in Chrome's PNG decoder. Once an image is decoded its encoded bytes are dropped. Each document keeps its list of available images to 64 entries and 64 MiB of decoded size. As with Chrome's `kMaxPinnedImageBytes`, a context runs its queued drawing once the images it holds reach 100 MB, instead of keeping them until its pixels are read.
- CMYK and YCCK JPEGs are converted into Display P3 through their embedded ICC lookup table (`lut8` or `lut16`).

## Text

- The font string is parsed by Stylo's `font` shorthand through the same functions that CSSOM uses. JavaScript resolves the size to pixels, with `em` and percentages relative to the canvas element's computed font size or 10px without an element and `lh` relative to its line height, and serializes the font without `line-height`.
- Parley shapes the text with the font collection of the canvas's window: system fonts by default, or the window's `fonts` option, with `sans-serif` appended as the last family. The collection also holds the loaded fonts in the `document.fonts` of the canvas's document. vello draws the glyph runs.
- Text is laid out with the context's `direction` as its bidi base direction.
- The alphabetic, hanging and ideographic baselines come from the font's BASE table, and the em box is the ascent and descent scaled to sum to 1em. Without a BASE table the hanging baseline sits at 0.8 of the ascent and the ideographic baseline at the descent. `maxWidth` scales the text horizontally around the anchor, and `fontKerning: "none"` turns kerning off.
- `measureText` returns the advance width, the ink bounds from skrifa's glyph metrics, and the font's ascent and descent.
- `TextMetrics.getIndexFromOffset`, `getSelectionRects`, `getActualBoundingBox` and `getTextClusters`, and the context's `fillTextCluster` and `strokeTextCluster`, answer from the same Parley layout the text is drawn with.

## Images and bitmaps

- `img` elements load in a queued task through the window's `fetchResource` option, or `loadBinary` when it is not set (`data:` and `blob:` URLs always work), fire `load` or `error`, and pass their natural size to layout. Images created by the parser start loading when they are connected.
- `drawImage` and `createPattern` accept `img`, `canvas`, `OffscreenCanvas` and `ImageBitmap`. A broken image throws `InvalidStateError`, and an image that has not loaded draws nothing.
- `createImageBitmap` also accepts `ImageData` and `Blob`, and crops, resizes and flips through a temporary context.
- `OffscreenCanvas` uses the same context code with the `OffscreenCanvasRenderingContext2D` interface. `transferToImageBitmap` takes a snapshot of the bitmap and clears it without resetting the context state.
- `ImageBitmap` and `ImageData` are serializable through structured cloning (`src-js/structured-clone.ts`), and `ImageBitmap` is transferable. `postMessage` with a transfer list, `structuredClone` and history state use it, and clones are created in the target window's realm.
- `getContext('bitmaprenderer')` returns an `ImageBitmapRenderingContext` on canvas elements. `OffscreenCanvas` does not offer it.
- SVG `<image>` elements, including those created by the parser, load their `href` and can be canvas image sources.
- SVG documents are rasterized at their natural size: the root's `width` and `height` (or its `viewBox`, or 300x150), the `viewBox` transform, `g` transforms, `fill`, `stroke`, `stroke-width`, `fill-rule`, `fill-opacity` and `stroke-opacity` from attributes or style declarations, percentage lengths, and `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon` and `path`. Text, `use`, gradients, patterns, clip paths and masks are not drawn.
- An image whose natural width or height is 0 is not usable as an image source.
- Canvases, patterns and `ImageBitmap` objects track whether they are origin-clean, and `reset()` or a change to a canvas's `width` or `height` makes it origin-clean again. Reading pixels from a tainted canvas throws `SecurityError`, and cloning a tainted `ImageBitmap` throws `DataCloneError`. Images from `blob:` URLs are origin-clean.

## HTML-in-canvas

- A canvas with `content=drawable` keeps its own size. Its children are laid out in block flow inside its content box. Its direct children are blockified and forced to `position: static` by Stylo's `StyleAdjuster`. Drawable elements get `isolation: isolate` and become the containing block of absolutely and fixed positioned descendants.
- The paint step runs in the rendering update after `IntersectionObserver`. For each drawable element, it builds a display list: backgrounds, borders, border radius, text, images, transforms, opacity, overflow clips, masks, SVG and iframes. It compares a fingerprint of the list with the previous one. The list includes the scroll offsets of scroll containers and the offsets of sticky boxes, so scrolling inside a drawable element fires `paint`.
- `CanvasPaintEvent` goes to child frames first, and within a document in reverse tree order. When a nested canvas is painted again, the outer canvas that holds it counts as changed too. `requestPaint()`, or an attribute change in a document that has drawable canvases, schedules a rendering update.
- `drawElementImage()`, `captureElementImage()` and `ElementImage` rasterize the snapshot in the target canvas color space, including Display P3, and draw it through the same path as `drawImage`. The default size is the CSS size times the canvas grid scale. Drawing updates `canvasTransform` and `canvasClip` automatically.
- `updateElementGeometry()` computes transforms in CSS pixels. The drawable element border box is placed at the canvas content origin and its CSS transform applies first. `getBoundingClientRect` and hit testing use the result. Hit testing only inspects the ordered list that the canvas keeps.
- Cross-origin images, CSS images and iframes, tainted canvases and gradients or patterns from outside the subtree are not drawn. Visited state is not supported, so links always paint with unvisited colors. CSS images load when a snapshot needs them, and canvas painting waits until they finish loading.
- Element images also paint `::first-line`, `::first-letter`, inline SVG with `use`, gradients and patterns, and images from `embed` and `object`.
- `transferControlToOffscreen()` sends size and contents to the placeholder canvas in the rendering update. `OffscreenCanvas` element geometry updates are batched in a microtask, and `elementgeometryupdate` fires when they finish.

## Media elements

- `crates/chamdom/src/media.rs` reads container headers for WebM/Matroska, MP4 (including fragmented MP4), Ogg (Vorbis, Opus, FLAC, Theora), WAV, FLAC and MP3. It extracts duration, the size of the first video track, audio and video track counts, and WebVTT track kinds inside WebM. As with FFmpeg in Chrome, an MP4 or Ogg file with more than 1000 tracks or streams fails. It does not decode media.
- `fetchResource` delivers the resource as it arrives, and the header is read once enough bytes are in; only those bytes are kept. `loadBinary`, `data:`, `blob:` and a `Blob` in `srcObject` deliver the whole resource at once.
- The HTML media steps run for metadata, `readyState` changes and events, autoplay, suspending on `preload="none"`, `play()` and `pause()` promises, and `load()` resolving or rejecting pending play promises.
- A playback clock advances `currentTime` in real time with `playbackRate`. `timeupdate` fires every 250 ms. `seeking`, `seeked`, `loop` and `ended` work. `buffered`, `played` and `seekable` return ranges, and a `#t=` media fragment sets the start position.
- Poster images give a video its size, and lazy posters wait until the video is visible. `controlsList`, `AudioTrack` lists and `VideoTrack` lists are implemented. Media elements removed from the document pause, and playing elements are kept alive from garbage collection.
- Text tracks support `TextTrack`, `TextTrackList`, `TextTrackCueList`, `VTTCue` with `getCueAsHTML`, `<track>` loading steps, automatic text track selection and a WebVTT parser. The cue processing algorithm runs on the playback clock, firing `enter`, `exit` and `cuechange` events and handling `pauseOnExit`. Character references in cue text are decoded with html5ever's table in `crates/chamdom/src/escape.rs`.
- Under the tentative permissions policy for media playback while not visible, when an iframe allow attribute disables the feature and an ancestor frame is not rendered, has `visibility: hidden`, or has an empty content box, `play()` rejects with `NotAllowedError` and playing media pauses.
- Media elements do not decode video frames or play audio. Without decoding, `buffered` is the share of bytes received. Text track loading does not perform CORS checks, so a cross-origin track without a `crossorigin` attribute fails. `MediaSource` and Web Audio are not implemented, and video frames cannot be used as canvas image sources.

## Fonts

- `document.fonts` is a `FontFaceSet`. Rust collects the `@font-face` rules in the document's sheets. After a `<style>` or `<link>` sheet is applied, and whenever `document.fonts` or canvas text is used, JavaScript loads each source in a queued task (the window's `load` event waits for these loads) and registers it with fontique under the declared family, weight, style and stretch. Only the rule from the highest cascade layer is used for a face, sources can be TrueType, OpenType or WOFF (as in Chrome, a font file or a decompressed WOFF over 128 MiB is refused), and among faces with the same family and descriptors the last one in the set wins, with faces added through `add()` after the `@font-face` rules.
- A document whose `document.fonts` holds a loaded face gets its own copy of its window's font collection with those faces added. Other documents do not see them, `delete()` and `clear()` take a face out, and releasing the document frees its collection and its `@font-face` faces. A `FontFace` object's font data is freed when the object is garbage collected.
- `document.fonts.ready` resolves when no font load is pending.

## Not implemented

- `url()` references to SVG filters, `feImage`, and drawing `turbulence`
- SVG text, `use`, paint servers, clip paths and masks in SVG images
- Video sources, because frames are not decoded
- Transferring `ImageBitmap` or `OffscreenCanvas` to workers, because workers are not implemented
- `toDataURL` and `toBlob` types other than PNG
- In drawable elements: `backdrop-filter`, `box-reflect`, `shape-outside`, SVG `mask` and `marker`, `use` elements that reference external documents, `::marker`, `::details-content`, `::selection`, and snapshots of inline drawable elements

## vello_cpu changes

`vendor/vello_cpu` is vello_cpu 0.5.0 with two changes on top of the unmodified release, and `[patch.crates-io]` points the workspace at it. vello_common is not changed.

- `RenderContext::render_f32_with` rasterizes into premultiplied f32 pixels, and `Resources::register_float_image` registers an f32 image and returns an image source that the fine rasterizer samples without converting to 8 bits, until `Resources::clear_float_images` drops it. Filter layers still render into RGBA8.
- The release runs a chain of blur, drop shadow, flood and offset primitives. The vendored copy also applies `feColorMatrix`, `feComponentTransfer` and square `feConvolveMatrix` kernels in the chain, per pixel on unpremultiplied colors, and primitives that are still missing leave the layer unchanged instead of panicking.

## Tests

The WPT runner includes `html/canvas`: 4,532 of 4,776 subtests pass in 2,365 files. In `element/`, `compositing` passes 98 of 98 subtests, `shadows` 59 of 59, `canvas-host` 66 of 66, `filters` 12 of 12, `layers` 25 of 25, `path-objects` 202 of 203, `fill-and-stroke-styles` 248 of 257 and `text` 183 of 188. In `element/manual/` and `offscreen/manual/`, the `draw-element-image` tests for HTML-in-canvas pass 234 of 279 subtests in 156 files.

Very wide strokes on segments shorter than the line width differ from browsers: kurbo joins the inner side of a corner with a straight line between the offset ends, while Skia goes through the corner point.
