use std::cell::{Cell, RefCell};

use html5ever::tendril::StrTendril;
use html5ever::tokenizer::states::RawKind;
use html5ever::tokenizer::{
    BufferQueue, Tag, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts,
};
use html5ever::{LocalName, local_name};

const BYTES_TO_CHECK_UNCONDITIONALLY: usize = 1024;

struct MetaScanner<F> {
    supported: F,
    in_head: Cell<bool>,
    late_tokens: Cell<Option<usize>>,
    found: RefCell<Option<String>>,
}

impl<F: Fn(&str) -> bool> MetaScanner<F> {
    fn meta_charset(&self, tag: &Tag) -> Option<String> {
        let mut got_pragma = false;
        let mut need_pragma = None;
        let mut charset = None;
        for attribute in &tag.attrs {
            let value = &*attribute.value;
            match attribute.name.local {
                local_name!("http-equiv") => {
                    got_pragma |= value.eq_ignore_ascii_case("content-type");
                }
                local_name!("content") if charset.is_none() => {
                    if let Some(label) =
                        content_charset(value).filter(|label| (self.supported)(label))
                    {
                        charset = Some(label.to_owned());
                        need_pragma = Some(true);
                    }
                }
                local_name!("charset") => {
                    charset = Some(value.to_owned()).filter(|label| (self.supported)(label));
                    need_pragma = Some(false);
                }
                _ => {}
            }
        }
        match need_pragma {
            Some(need) if !need || got_pragma => charset,
            _ => None,
        }
    }
}

impl<F: Fn(&str) -> bool> TokenSink for MetaScanner<F> {
    type Handle = ();

    fn process_token(&self, token: Token, _: u64) -> TokenSinkResult<()> {
        let late = self.late_tokens.get();
        let Token::TagToken(tag) = &token else {
            if !matches!(token, Token::ParseError(_)) {
                self.late_tokens.set(late.map(|count| count + 1));
            }
            return TokenSinkResult::Continue;
        };
        if late.is_some_and(|count| count > 0) && !self.in_head.get() {
            return TokenSinkResult::Script(());
        }
        self.late_tokens.set(late.map(|count| count + 1));
        let end = tag.kind == TagKind::EndTag;
        if !end
            && tag.name == local_name!("meta")
            && let Some(charset) = self.meta_charset(tag)
        {
            *self.found.borrow_mut() = Some(charset);
            return TokenSinkResult::Script(());
        }
        if !allowed_in_head(&tag.name, end) {
            self.in_head.set(false);
        }
        if late.is_some() && !self.in_head.get() {
            return TokenSinkResult::Script(());
        }
        if end {
            TokenSinkResult::Continue
        } else if tag.name == local_name!("plaintext") {
            TokenSinkResult::Plaintext
        } else {
            raw_kind(&tag.name).map_or(TokenSinkResult::Continue, TokenSinkResult::RawData)
        }
    }
}

fn allowed_in_head(name: &LocalName, end: bool) -> bool {
    matches!(
        *name,
        local_name!("script")
            | local_name!("noscript")
            | local_name!("style")
            | local_name!("link")
            | local_name!("meta")
            | local_name!("object")
            | local_name!("title")
            | local_name!("base")
    ) || (!end && matches!(*name, local_name!("html") | local_name!("head")))
}

fn raw_kind(name: &LocalName) -> Option<RawKind> {
    match *name {
        local_name!("title") | local_name!("textarea") => Some(RawKind::Rcdata),
        local_name!("style")
        | local_name!("iframe")
        | local_name!("xmp")
        | local_name!("noembed")
        | local_name!("noframes") => Some(RawKind::Rawtext),
        local_name!("script") => Some(RawKind::ScriptData),
        _ => None,
    }
}

fn content_charset(value: &str) -> Option<&str> {
    let lower = crate::simd::ascii_lowercase_cow(value);
    let bytes = value.as_bytes();
    let skip = |mut index: usize| {
        while bytes.get(index).is_some_and(u8::is_ascii_whitespace) {
            index += 1;
        }
        index
    };
    let mut position = 0;
    loop {
        let index = skip(lower[position..].find("charset")? + position + 7);
        if bytes.get(index) != Some(&b'=') {
            position = index;
            continue;
        }
        let index = skip(index + 1);
        let quote = *bytes.get(index)?;
        if quote == b'"' || quote == b'\'' {
            let rest = &value[index + 1..];
            return rest.find(char::from(quote)).map(|close| &rest[..close]);
        }
        let rest = &value[index..];
        let end = rest.find([' ', '\t', '\n', '\x0C', '\r', ';']);
        return Some(&rest[..end.unwrap_or(rest.len())]);
    }
}

pub fn prescan_meta_charset(text: &str, supported: impl Fn(&str) -> bool) -> Option<String> {
    let scanner = MetaScanner {
        supported,
        in_head: Cell::new(true),
        late_tokens: Cell::new(None),
        found: RefCell::new(None),
    };
    let tokenizer = Tokenizer::new(scanner, TokenizerOpts::default());
    let split = text
        .char_indices()
        .nth(BYTES_TO_CHECK_UNCONDITIONALLY - 1)
        .map_or(text.len(), |(index, _)| index);
    let input = BufferQueue::default();
    input.push_back(StrTendril::from(&text[..split]));
    while !input.is_empty() && tokenizer.sink.found.borrow().is_none() {
        let _ = tokenizer.feed(&input);
    }
    if tokenizer.sink.found.borrow().is_none() {
        tokenizer.sink.late_tokens.set(Some(0));
        input.push_back(StrTendril::from(&text[split..]));
        let _ = tokenizer.feed(&input);
    }
    tokenizer.sink.found.take()
}
