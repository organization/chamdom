use std::collections::HashMap;

const MAX_STREAMS: usize = 1000;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct MediaInfo {
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    pub audio_tracks: u32,
    pub video_tracks: u32,
    pub text_tracks: Vec<TextKind>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextKind {
    Subtitles = 1,
    Captions = 2,
    Descriptions = 3,
    Metadata = 4,
}

pub fn probe(bytes: &[u8]) -> Option<MediaInfo> {
    matroska(bytes)
        .or_else(|| mp4(bytes))
        .or_else(|| ogg(bytes))
        .or_else(|| wav(bytes))
        .or_else(|| flac(bytes))
        .or_else(|| mp3(bytes))
}

fn be(bytes: &[u8]) -> u64 {
    bytes
        .iter()
        .fold(0, |value, byte| value << 8 | u64::from(*byte))
}

fn le(bytes: &[u8]) -> u64 {
    bytes
        .iter()
        .rev()
        .fold(0, |value, byte| value << 8 | u64::from(*byte))
}

fn slice(bytes: &[u8], start: usize, length: usize) -> Option<&[u8]> {
    bytes.get(start..start.checked_add(length)?)
}

#[allow(clippy::cast_precision_loss)]
fn seconds(units: u64, rate: u64) -> f64 {
    if rate == 0 {
        f64::NAN
    } else {
        units as f64 / rate as f64
    }
}

fn clamp_u32(value: u64) -> u32 {
    u32::try_from(value).unwrap_or(u32::MAX)
}

fn vint(bytes: &[u8], marker: bool) -> Option<(u64, usize, bool)> {
    let first = *bytes.first()?;
    let length = first.leading_zeros() as usize + 1;
    if length > 8 {
        return None;
    }
    let head = if marker {
        first
    } else {
        first
            & (0xff_u8
                .checked_shr(u32::try_from(length).ok()?)
                .unwrap_or(0))
    };
    let value = slice(bytes, 1, length - 1)?
        .iter()
        .fold(u64::from(head), |value, byte| value << 8 | u64::from(*byte));
    let unknown = !marker && value == (1_u64 << (7 * length)) - 1;
    Some((value, length, unknown))
}

struct Element<'a> {
    id: u64,
    body: &'a [u8],
    unknown: bool,
}

fn elements(bytes: &[u8]) -> impl Iterator<Item = Element<'_>> {
    let mut rest = bytes;
    std::iter::from_fn(move || {
        let (id, id_length, _) = vint(rest, true)?;
        let (size, size_length, unknown) = vint(rest.get(id_length..)?, false)?;
        let start = id_length + size_length;
        let available = rest.len().checked_sub(start)?;
        let length = if unknown {
            available
        } else {
            usize::try_from(size).map_or(available, |size| size.min(available))
        };
        let body = &rest[start..start + length];
        rest = &rest[start + length..];
        Some(Element { id, body, unknown })
    })
}

fn ebml_float(bytes: &[u8]) -> Option<f64> {
    match bytes.len() {
        4 => Some(f64::from(f32::from_bits(u32::try_from(be(bytes)).ok()?))),
        8 => Some(f64::from_bits(be(bytes))),
        _ => None,
    }
}

fn matroska(bytes: &[u8]) -> Option<MediaInfo> {
    let mut top = elements(bytes);
    let header = top.next().filter(|element| element.id == 0x1A45_DFA3)?;
    let doc_type = elements(header.body).find(|element| element.id == 0x4282)?;
    let end = doc_type
        .body
        .iter()
        .rposition(|byte| *byte != 0)
        .map_or(0, |last| last + 1);
    if !matches!(&doc_type.body[..end], b"webm" | b"matroska") {
        return None;
    }
    let segment = top.find(|element| element.id == 0x1853_8067)?;
    let mut scale = 1_000_000_u64;
    let mut duration = None;
    let mut info = MediaInfo::default();
    let mut latest = 0_u64;
    for child in elements(segment.body) {
        match child.id {
            0x1549_A966 => {
                for field in elements(child.body) {
                    match field.id {
                        0x2A_D7B1 => scale = be(field.body),
                        0x4489 => duration = ebml_float(field.body),
                        _ => {}
                    }
                }
            }
            0x1654_AE6B => {
                for entry in elements(child.body).filter(|element| element.id == 0xAE) {
                    matroska_track(entry.body, &mut info);
                }
            }
            0x1F43_B675 if duration.is_none() => {
                latest = latest.max(cluster_end(child.body));
                if child.unknown {
                    break;
                }
            }
            _ => {}
        }
    }
    #[allow(clippy::cast_precision_loss)]
    let ticks = duration.unwrap_or(latest as f64);
    info.duration = ticks * seconds(scale, 1_000_000_000);
    Some(info)
}

fn matroska_track(entry: &[u8], info: &mut MediaInfo) {
    let mut kind = 0;
    let mut codec: &[u8] = b"";
    let mut pixels = (0, 0);
    let mut display = (0, 0);
    for field in elements(entry) {
        match field.id {
            0x83 => kind = be(field.body),
            0x86 => codec = field.body,
            0xE0 => {
                for video in elements(field.body) {
                    match video.id {
                        0xB0 => pixels.0 = be(video.body),
                        0xBA => pixels.1 = be(video.body),
                        0x54B0 => display.0 = be(video.body),
                        0x54BA => display.1 = be(video.body),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    match kind {
        1 => {
            info.video_tracks += 1;
            if info.video_tracks == 1 {
                let (width, height) = if display.0 > 0 && display.1 > 0 {
                    display
                } else {
                    pixels
                };
                info.width = clamp_u32(width);
                info.height = clamp_u32(height);
            }
        }
        2 => info.audio_tracks += 1,
        0x11 => info.text_tracks.extend(match codec {
            b"D_WEBVTT/SUBTITLES" | b"S_TEXT/WEBVTT" => Some(TextKind::Subtitles),
            b"D_WEBVTT/CAPTIONS" => Some(TextKind::Captions),
            b"D_WEBVTT/DESCRIPTIONS" => Some(TextKind::Descriptions),
            b"D_WEBVTT/METADATA" => Some(TextKind::Metadata),
            _ => None,
        }),
        _ => {}
    }
}

fn cluster_end(cluster: &[u8]) -> u64 {
    let mut base = 0_u64;
    let mut latest = 0_u64;
    let mut block = |payload: &[u8], extra: u64, base: u64| {
        if let Some((_, length, _)) = vint(payload, false)
            && let Some(offset) = slice(payload, length, 2)
        {
            let relative = i16::from_be_bytes([offset[0], offset[1]]);
            let start = base.saturating_add_signed(i64::from(relative));
            latest = latest.max(start.saturating_add(extra));
        }
    };
    for element in elements(cluster) {
        match element.id {
            0xE7 => base = be(element.body),
            0xA3 => block(element.body, 0, base),
            0xA0 => {
                let mut payload = None;
                let mut length = 0;
                for part in elements(element.body) {
                    match part.id {
                        0xA1 => payload = Some(part.body),
                        0x9B => length = be(part.body),
                        _ => {}
                    }
                }
                if let Some(payload) = payload {
                    block(payload, length, base);
                }
            }
            _ => {}
        }
    }
    latest.max(base)
}

fn boxes(bytes: &[u8]) -> impl Iterator<Item = ([u8; 4], &[u8])> {
    let mut rest = bytes;
    std::iter::from_fn(move || {
        let size = be(slice(rest, 0, 4)?);
        let kind: [u8; 4] = slice(rest, 4, 4)?.try_into().ok()?;
        let (header, size) = match size {
            0 => (8, rest.len() as u64),
            1 => (16, be(slice(rest, 8, 8)?)),
            size => (8, size),
        };
        let size = usize::try_from(size).ok()?.min(rest.len());
        let body = rest.get(header..size)?;
        rest = &rest[size..];
        Some((kind, body))
    })
}

fn child(bytes: &[u8], kind: [u8; 4]) -> Option<&[u8]> {
    boxes(bytes)
        .find(|(name, _)| *name == kind)
        .map(|(_, body)| body)
}

fn mp4(bytes: &[u8]) -> Option<MediaInfo> {
    let (first, _) = boxes(bytes).next()?;
    if &first != b"ftyp" && &first != b"styp" {
        return None;
    }
    let moov = child(bytes, *b"moov")?;
    let mvhd = child(moov, *b"mvhd")?;
    let (timescale, mut length) = if mvhd.first() == Some(&1) {
        (be(slice(mvhd, 20, 4)?), be(slice(mvhd, 24, 8)?))
    } else {
        (be(slice(mvhd, 12, 4)?), be(slice(mvhd, 16, 4)?))
    };
    if boxes(moov).filter(|(kind, _)| kind == b"trak").count() > MAX_STREAMS {
        return None;
    }
    let mut info = MediaInfo::default();
    let mut tracks = HashMap::new();
    for (kind, trak) in boxes(moov) {
        if &kind != b"trak" {
            continue;
        }
        let Some(tkhd) = child(trak, *b"tkhd") else {
            continue;
        };
        let wide = tkhd.first() == Some(&1);
        let id = be(slice(tkhd, if wide { 20 } else { 12 }, 4).unwrap_or_default());
        let size = slice(tkhd, if wide { 88 } else { 76 }, 8);
        let mdia = child(trak, *b"mdia");
        let handler = mdia
            .and_then(|mdia| child(mdia, *b"hdlr"))
            .and_then(|hdlr| slice(hdlr, 8, 4));
        if let Some(mdhd) = mdia.and_then(|mdia| child(mdia, *b"mdhd")) {
            let offset = if mdhd.first() == Some(&1) { 20 } else { 12 };
            tracks
                .entry(id)
                .or_insert_with(|| be(slice(mdhd, offset, 4).unwrap_or_default()));
        }
        match handler {
            Some(b"vide") => {
                info.video_tracks += 1;
                if info.video_tracks == 1
                    && let Some(size) = size
                {
                    info.width = clamp_u32(be(&size[..4]) >> 16);
                    info.height = clamp_u32(be(&size[4..]) >> 16);
                }
            }
            Some(b"soun") => info.audio_tracks += 1,
            _ => {}
        }
    }
    if length == 0 {
        length = child(moov, *b"mvex")
            .and_then(|mvex| child(mvex, *b"mehd"))
            .and_then(|mehd| {
                if mehd.first() == Some(&1) {
                    slice(mehd, 4, 8)
                } else {
                    slice(mehd, 4, 4)
                }
            })
            .map_or(0, be);
    }
    info.duration = if length == 0 {
        fragments_end(bytes, &tracks)
    } else {
        seconds(length, timescale)
    };
    Some(info)
}

fn fragments_end(bytes: &[u8], tracks: &HashMap<u64, u64>) -> f64 {
    let mut latest = 0.0_f64;
    for (kind, moof) in boxes(bytes) {
        if &kind != b"moof" {
            continue;
        }
        for (kind, traf) in boxes(moof) {
            if &kind != b"traf" {
                continue;
            }
            if let Some(end) = fragment_end(traf, tracks) {
                latest = latest.max(end);
            }
        }
    }
    latest
}

fn fragment_end(traf: &[u8], tracks: &HashMap<u64, u64>) -> Option<f64> {
    let tfhd = child(traf, *b"tfhd")?;
    let flags = be(slice(tfhd, 1, 3)?);
    let id = be(slice(tfhd, 4, 4)?);
    let mut offset = 8;
    if flags & 0x1 != 0 {
        offset += 8;
    }
    if flags & 0x2 != 0 {
        offset += 4;
    }
    let default_duration = if flags & 0x8 == 0 {
        0
    } else {
        be(slice(tfhd, offset, 4)?)
    };
    let start = child(traf, *b"tfdt").map_or(Some(0), |tfdt| {
        if tfdt.first() == Some(&1) {
            slice(tfdt, 4, 8).map(be)
        } else {
            slice(tfdt, 4, 4).map(be)
        }
    })?;
    let mut total = 0_u64;
    for (kind, trun) in boxes(traf) {
        if &kind != b"trun" {
            continue;
        }
        let flags = be(slice(trun, 1, 3)?);
        let count = be(slice(trun, 4, 4)?);
        let mut cursor = 8;
        if flags & 0x1 != 0 {
            cursor += 4;
        }
        if flags & 0x4 != 0 {
            cursor += 4;
        }
        let stride = [0x100, 0x200, 0x400, 0x800]
            .iter()
            .filter(|bit| flags & **bit != 0)
            .count()
            * 4;
        if flags & 0x100 == 0 {
            total = total.saturating_add(default_duration.saturating_mul(count));
            continue;
        }
        for _ in 0..count {
            total = total.saturating_add(be(slice(trun, cursor, 4)?));
            cursor += stride;
        }
    }
    let timescale = *tracks.get(&id)?;
    Some(seconds(start.saturating_add(total), timescale))
}

struct Stream {
    rate: u64,
    scale: u64,
    skip: u64,
    shift: u32,
    granule: u64,
}

fn ogg(bytes: &[u8]) -> Option<MediaInfo> {
    if !bytes.starts_with(b"OggS") {
        return None;
    }
    let mut info = MediaInfo::default();
    let mut streams: Vec<Stream> = Vec::new();
    let mut serials: HashMap<u64, usize> = HashMap::new();
    let mut position = 0;
    while let Some(header) = slice(bytes, position, 27) {
        if &header[..4] != b"OggS" {
            break;
        }
        let segments = usize::from(header[26]);
        let table = slice(bytes, position + 27, segments)?;
        let length: usize = table.iter().map(|byte| usize::from(*byte)).sum();
        let body_start = position + 27 + segments;
        let body = bytes.get(body_start..(body_start + length).min(bytes.len()))?;
        let granule = le(&header[6..14]);
        let serial = le(&header[14..18]);
        if header[5] & 0x2 != 0 {
            let mut stream = Stream {
                rate: 0,
                scale: 1,
                skip: 0,
                shift: 0,
                granule: 0,
            };
            ogg_codec(body, &mut stream, &mut info);
            serials.entry(serial).or_insert(streams.len());
            streams.push(stream);
            if streams.len() > MAX_STREAMS {
                return None;
            }
        } else if granule != u64::MAX
            && let Some(&index) = serials.get(&serial)
        {
            let stream = &mut streams[index];
            stream.granule = stream.granule.max(granule);
        }
        position = body_start + length;
    }
    info.duration = streams
        .iter()
        .filter(|stream| stream.rate > 0)
        .map(|stream| {
            let units = if stream.shift > 0 {
                (stream.granule >> stream.shift) + (stream.granule & ((1 << stream.shift) - 1)) + 1
            } else {
                stream.granule.saturating_sub(stream.skip)
            };
            seconds(units.saturating_mul(stream.scale), stream.rate)
        })
        .fold(0.0, f64::max);
    Some(info)
}

fn ogg_codec(packet: &[u8], stream: &mut Stream, info: &mut MediaInfo) {
    if packet.starts_with(b"\x01vorbis") {
        info.audio_tracks += 1;
        stream.rate = slice(packet, 12, 4).map_or(0, le);
    } else if packet.starts_with(b"OpusHead") {
        info.audio_tracks += 1;
        stream.rate = 48_000;
        stream.skip = slice(packet, 10, 2).map_or(0, le);
    } else if packet.starts_with(b"\x7fFLAC") {
        info.audio_tracks += 1;
        stream.rate = slice(packet, 27, 3).map_or(0, |bits| be(bits) >> 4);
    } else if packet.starts_with(b"\x80theora")
        && let Some(header) = slice(packet, 7, 35)
    {
        info.video_tracks += 1;
        if info.video_tracks == 1 {
            info.width = clamp_u32(be(&header[7..10]));
            info.height = clamp_u32(be(&header[10..13]));
        }
        stream.rate = be(&header[15..19]);
        stream.scale = be(&header[19..23]);
        stream.shift = u32::try_from((be(&header[33..35]) >> 5) & 0x1f).unwrap_or(0);
    }
}

fn wav(bytes: &[u8]) -> Option<MediaInfo> {
    if !bytes.starts_with(b"RIFF") || slice(bytes, 8, 4)? != b"WAVE" {
        return None;
    }
    let mut rate = 0;
    let mut data = 0;
    let mut position = 12;
    while let Some(header) = slice(bytes, position, 8) {
        let size = usize::try_from(le(&header[4..])).ok()?;
        match &header[..4] {
            b"fmt " => rate = slice(bytes, position + 16, 4).map_or(0, le),
            b"data" => data = u64::try_from(size.min(bytes.len() - position - 8)).unwrap_or(0),
            _ => {}
        }
        position = position.checked_add(size.checked_add(8 + (size & 1))?)?;
    }
    Some(MediaInfo {
        duration: seconds(data, rate),
        audio_tracks: 1,
        ..MediaInfo::default()
    })
}

fn flac(bytes: &[u8]) -> Option<MediaInfo> {
    if !bytes.starts_with(b"fLaC") {
        return None;
    }
    let info = slice(bytes, 8, 18)?;
    let rate = be(&info[10..13]) >> 4;
    let samples = be(&info[13..18]) & 0xf_ffff_ffff;
    Some(MediaInfo {
        duration: seconds(samples, rate),
        audio_tracks: 1,
        ..MediaInfo::default()
    })
}

struct Frame {
    length: usize,
    samples: u64,
    rate: u64,
    side: usize,
}

fn mp3_frame(header: &[u8]) -> Option<Frame> {
    const RATES: [u64; 3] = [44_100, 48_000, 32_000];
    const V1: [[u64; 15]; 3] = [
        [
            0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448,
        ],
        [
            0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384,
        ],
        [
            0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
        ],
    ];
    const V2: [[u64; 15]; 2] = [
        [
            0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256,
        ],
        [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
    ];
    if header.len() < 4 || header[0] != 0xff || header[1] & 0xe0 != 0xe0 {
        return None;
    }
    let version = (header[1] >> 3) & 3;
    let layer = (header[1] >> 1) & 3;
    let bitrate = usize::from(header[2] >> 4);
    let rate_index = usize::from((header[2] >> 2) & 3);
    if version == 1 || layer == 0 || bitrate == 0 || bitrate == 15 || rate_index == 3 {
        return None;
    }
    let padding = u64::from((header[2] >> 1) & 1);
    let mpeg1 = version == 3;
    let rate = RATES[rate_index]
        >> match version {
            3 => 0,
            2 => 1,
            _ => 2,
        };
    let kbps = if mpeg1 {
        V1[usize::from(3 - layer)][bitrate]
    } else {
        V2[usize::from(layer != 3)][bitrate]
    } * 1000;
    let (length, samples) = match layer {
        3 => ((12 * kbps / rate + padding) * 4, 384),
        2 => (144 * kbps / rate + padding, 1152),
        _ if mpeg1 => (144 * kbps / rate + padding, 1152),
        _ => (72 * kbps / rate + padding, 576),
    };
    let mono = header[3] >> 6 == 3;
    let side = match (mpeg1, mono) {
        (true, false) => 32,
        (true, true) | (false, false) => 17,
        (false, true) => 9,
    };
    Some(Frame {
        length: usize::try_from(length).ok()?,
        samples,
        rate,
        side,
    })
}

fn mp3(bytes: &[u8]) -> Option<MediaInfo> {
    let mut position = 0;
    if bytes.starts_with(b"ID3") {
        let size = slice(bytes, 6, 4)?
            .iter()
            .fold(0, |value, byte| value << 7 | usize::from(byte & 0x7f));
        let footer = if bytes[5] & 0x10 == 0 { 0 } else { 10 };
        position = 10 + size + footer;
    }
    let first = mp3_frame(bytes.get(position..)?)?;
    let second = mp3_frame(bytes.get(position + first.length..)?);
    if second.is_none() && position + first.length < bytes.len() {
        return None;
    }
    if matches!(
        slice(bytes, position + 4 + first.side, 4),
        Some(b"Xing" | b"Info")
    ) {
        position += first.length;
    }
    let mut samples = 0;
    while let Some(frame) = bytes.get(position..).and_then(mp3_frame) {
        samples += frame.samples;
        position += frame.length.max(1);
    }
    let rate = first.rate;
    Some(MediaInfo {
        duration: seconds(samples, rate),
        audio_tracks: 1,
        ..MediaInfo::default()
    })
}
