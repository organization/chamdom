# Canvas

## Context

chamdom implements the 2D canvas context in Rust and renders it with vello_cpu. The Rust side lives in `crates/chamdom/src/canvas` (`mod.rs` for contexts, state and drawing, `path.rs`, `color.rs`, `text.rs`, `image.rs`) and `napi/chamdom/src/canvas.rs`. The JavaScript side lives in `napi/chamdom/src-js/impl`: `canvas.ts` (`HTMLCanvasElement`, `CanvasRenderingContext2D`, `OffscreenCanvas`, `Path2D`, `CanvasGradient`, `CanvasPattern`, `ImageData`, `ImageBitmap`, `createImageBitmap`, `TextMetrics`), `image.ts` (`HTMLImageElement` loading), `fonts.ts` (`FontFace`, `FontFaceSet`, `document.fonts`), `matrix.ts` (`DOMMatrix`, `DOMPoint`) and `fetch.ts` (a subset of `fetch` and `Response`).

| Crate      | Version                               | Use                                                  |
| ---------- | ------------------------------------- | ---------------------------------------------------- |
| vello_cpu  | 0.3.0 (`std`, `text`, `f32_pipeline`) | Rasterization                                        |
| parley     | 0.12.0                                | Text shaping, with the font context that layout uses |
| skrifa     | 0.44.0                                | Glyph bounds for `measureText`                       |
| zune-png   | 0.5.2                                 | PNG decoding and the PNG encoder behind `toDataURL`  |
| zune-jpeg  | 0.5.15                                | JPEG decoding                                        |
| gif        | 0.14.2                                | GIF decoding, first frame only                       |
| image-webp | 0.2.4                                 | WebP decoding                                        |

## Bitmap and rendering

- Each context owns a premultiplied RGBA8 `Pixmap`. `getImageData` unpremultiplies with rounding and `putImageData` premultiplies.
- Drawing commands go into one vello_cpu `RenderContext` and are rasterized only when pixels are needed: `getImageData`, `putImageData`, `toDataURL`, `toBlob`, `convertToBlob`, and when the canvas is the source of `drawImage`, `createPattern` or `createImageBitmap`.
- A batch that only uses `source-over` is rasterized onto the existing bitmap. Other composite operations need the existing pixels in the scene, so the context first flushes the pending `source-over` batch, then starts a scene whose first command draws the current bitmap as an image, and rasterizes that scene into a cleared target.
- A draw with a clip, a `globalAlpha` below 1 or a composite operation other than `source-over` is wrapped in one vello layer that carries the blend mode, the alpha and the clip. A single clip path becomes the layer's clip path. Several clip paths are rasterized into an alpha mask once per clip state and passed as the layer mask.
- `clearRect` draws the rectangle with `destination-out` inside the clip.
- `filter` accepts any value the CSS `filter` property accepts and ignores empty strings and CSS-wide keywords. A value that is a single `blur()` or `drop-shadow()` wraps each drawing in a vello filter layer with an identity transform, inside the shadow and compositing layers. Other values, including lists of several functions, draw without an effect, because vello 0.3 supports only one filter primitive per layer and no color matrix filters.
- Shadows use vello's `DropShadowOnly` filter in a layer pushed with an identity transform, so `shadowOffsetX`, `shadowOffsetY` and `shadowBlur` (a standard deviation of `shadowBlur / 2`) are in canvas pixels and ignore the current transform. The shadow layer is composited before the shape with the same composite operation, alpha and clip.

## Paths and transforms

- Points are transformed by the current transform when they are added, so the context path is stored in canvas pixels. `Path2D` objects are stored untransformed and transformed when they are filled, stroked or used as a clip.
- Fills draw the device-space path with an identity transform and give the paint the current transform. Strokes map the path back through the inverse transform and stroke it with the current transform, so line width and dashes are in user units. Nothing is stroked when the transform cannot be inverted.
- `arc`, `ellipse`, `arcTo` and `roundRect` follow the HTML spec's argument checks and build kurbo arcs as cubic curves. `isPointInPath` counts points on the edge as inside.

## Styles

- Colors are parsed with Stylo's `Color::parse_and_compute`. `currentcolor` resolves to the computed color of the canvas element, and to black when there is no connected element, as with offscreen canvases and gradient stops.
- Colors are stored as 8-bit RGBA and serialized as `#rrggbb` when opaque and as `rgba()` otherwise. The alpha is written with two decimals when that rounds back to the same 8-bit value, and with three otherwise.
- Gradients use peniko gradients with pad extend, and stops are interpolated in unpremultiplied space as the canvas spec requires. A conic gradient is a sweep from 0 to 2π rotated through the paint transform, because vello does not wrap sweep angles.
- Patterns are image paints with repeat or pad extend. For `no-repeat`, `repeat-x` and `repeat-y`, the draw is clipped to the image along the axes that do not repeat.

## Color spaces

- Canvas contexts, `ImageData` and decoded images carry a color profile, implemented in `crates/chamdom/src/canvas/profile.rs`.
- A decoded image takes its profile from the PNG `cICP` chunk (checked first), the PNG `iCCP` chunk, JPEG and WebP ICC data, or the PNG sRGB default.
- `getContext` reads `colorSpace` (`"srgb"` or `"display-p3"`) and its other options in dictionary order.
- Conversions between color spaces go through XYZ D50 as CSS Color 4 describes. They apply to `drawImage`, patterns, `putImageData`, and `getImageData` with a `colorSpace` argument.
- CSS colors are converted into the canvas color space, and `fillStyle` and `strokeStyle` serialize them the HTML-compatible way.
- PNGs from `toDataURL` and `toBlob` carry a `cICP` chunk for the canvas color space.
- The bitmap stays 8 bits per channel because vello_cpu renders only into 8-bit targets, so `colorType: "float16"` is not supported.
- EXIF orientation is applied when JPEG and PNG images are decoded.
- CMYK and YCCK JPEGs are converted into Display P3 through their embedded ICC lookup table (`lut8` or `lut16`).

## Text

- The font string is parsed by Stylo's `font` shorthand through the same functions that CSSOM uses. JavaScript resolves the size to pixels, with `em` and percentages relative to the canvas element's computed font size or 10px without an element, and serializes the font without `line-height`.
- Parley shapes the text with the shared font context, which maps every generic family to Ahem and also holds fonts registered from `@font-face` rules and `FontFace` objects. vello draws the glyph runs.
- `textBaseline` offsets come from the font's ascent and descent, and the hanging baseline sits at 0.8 of the ascent. `maxWidth` scales the text horizontally around the anchor.
- `measureText` returns the advance width, the ink bounds from skrifa's glyph metrics, and the font's ascent and descent.

## Images and bitmaps

- `img` elements load through the window's `loadBinary` option in a queued task (`data:` URLs always work), fire `load` or `error`, and pass their natural size to layout. Images created by the parser start loading when they are connected.
- `drawImage` and `createPattern` accept `img`, `canvas`, `OffscreenCanvas` and `ImageBitmap`. A broken image throws `InvalidStateError`, and an image that has not loaded draws nothing.
- `createImageBitmap` also accepts `ImageData` and `Blob`, and crops, resizes and flips through a temporary context.
- `OffscreenCanvas` uses the same context code with the `OffscreenCanvasRenderingContext2D` interface. `transferToImageBitmap` takes a snapshot of the bitmap and clears it without resetting the context state.
- `ImageBitmap` and `ImageData` are serializable through structured cloning (`src-js/structured-clone.ts`), and `ImageBitmap` is transferable. `postMessage` with a transfer list, `structuredClone` and history state use it, and clones are created in the target window's realm.
- `getContext('bitmaprenderer')` returns an `ImageBitmapRenderingContext` on canvas elements. `OffscreenCanvas` does not offer it.
- SVG `<image>` elements load their `href` and can be canvas image sources.
- Canvases, patterns and `ImageBitmap` objects track whether they are origin-clean. Reading pixels from a tainted canvas throws `SecurityError`, and cloning a tainted `ImageBitmap` throws `DataCloneError`. Images from `blob:` URLs are origin-clean.
- Media elements run the resource selection algorithm. chamdom does not decode media, so every resource ends in the failure steps: `MediaError` code 4 and an `error` event.

## Fonts

- `document.fonts` is a `FontFaceSet`. Rust collects the `@font-face` rules in the document's sheets, and JavaScript loads each source in a queued task and registers it with fontique under the declared family, weight, style and stretch.
- Registered fonts are shared by the whole process, not kept per document.
- `document.fonts.ready` resolves when no font load is pending.

## Not implemented

- `filter` functions other than a single `blur()` or `drop-shadow()`, and `CanvasFilter`
- `beginLayer` and `endLayer`
- `colorType: "float16"`
- SVG images in `img` elements, because there is no SVG rasterizer
- The `TextMetrics` selection methods
- Video sources
- `toDataURL` types other than PNG
- `transferControlToOffscreen`

## Tests

The WPT runner includes `html/canvas`: 3900 of 4764 subtests pass in 2365 files. In `element/`, `compositing` passes 98 of 98 subtests, `shadows` 59 of 59, `canvas-host` 66 of 66, `path-objects` 201 of 203, `fill-and-stroke-styles` 245 of 257 and `text` 82 of 188.

Very wide strokes on segments shorter than the line width differ from browsers: kurbo joins the inner side of a corner with a straight line between the offset ends, while Skia goes through the corner point.
