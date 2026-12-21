use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use html5ever::{LocalName, Namespace, QualName, local_name, ns};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SanitizerName {
    pub name: String,
    pub namespace: Option<String>,
}

#[derive(Clone, Debug)]
pub struct SanitizerElement {
    pub name: SanitizerName,
    pub attributes: Option<Vec<SanitizerName>>,
    pub remove_attributes: Option<Vec<SanitizerName>>,
}

#[derive(Clone, Debug, Default)]
pub struct SanitizerElementIndex {
    attributes: Option<HashSet<(LocalName, Namespace)>>,
    remove_attributes: Option<HashSet<(LocalName, Namespace)>>,
}

#[derive(Clone, Debug, Default)]
pub struct SanitizerIndex {
    elements: Option<HashMap<(LocalName, Namespace), SanitizerElementIndex>>,
    remove_elements: HashSet<(LocalName, Namespace)>,
    replace_with_children_elements: HashSet<(LocalName, Namespace)>,
    attributes: Option<HashSet<(LocalName, Namespace)>>,
    remove_attributes: HashSet<(LocalName, Namespace)>,
    processing_instructions: Option<HashSet<String>>,
    remove_processing_instructions: HashSet<String>,
}

fn name_key(item: &SanitizerName) -> (LocalName, Namespace) {
    (
        LocalName::from(item.name.as_str()),
        Namespace::from(item.namespace.as_deref().unwrap_or("")),
    )
}

fn qual_key(name: &QualName) -> (LocalName, Namespace) {
    (name.local.clone(), name.ns.clone())
}

fn name_set(list: &[SanitizerName]) -> HashSet<(LocalName, Namespace)> {
    list.iter().map(name_key).collect()
}

impl SanitizerIndex {
    fn build(sanitizer: &Sanitizer) -> Self {
        let elements = sanitizer.elements.as_ref().map(|elements| {
            let mut map = HashMap::with_capacity(elements.len());
            for element in elements {
                map.entry(name_key(&element.name))
                    .or_insert_with(|| SanitizerElementIndex {
                        attributes: element.attributes.as_deref().map(name_set),
                        remove_attributes: element.remove_attributes.as_deref().map(name_set),
                    });
            }
            map
        });
        Self {
            elements,
            remove_elements: name_set(&sanitizer.remove_elements),
            replace_with_children_elements: name_set(&sanitizer.replace_with_children_elements),
            attributes: sanitizer.attributes.as_deref().map(name_set),
            remove_attributes: name_set(&sanitizer.remove_attributes),
            processing_instructions: sanitizer
                .processing_instructions
                .as_ref()
                .map(|list| list.iter().cloned().collect()),
            remove_processing_instructions: sanitizer
                .remove_processing_instructions
                .iter()
                .cloned()
                .collect(),
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct Sanitizer {
    pub elements: Option<Vec<SanitizerElement>>,
    pub remove_elements: Vec<SanitizerName>,
    pub replace_with_children_elements: Vec<SanitizerName>,
    pub attributes: Option<Vec<SanitizerName>>,
    pub remove_attributes: Vec<SanitizerName>,
    pub processing_instructions: Option<Vec<String>>,
    pub remove_processing_instructions: Vec<String>,
    pub comments: bool,
    pub data_attributes: bool,
    pub javascript_urls: bool,
    #[doc(hidden)]
    pub index: OnceLock<SanitizerIndex>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum SanitizerAction {
    Keep,
    ReplaceWithChildren,
    Remove,
}

fn contains_javascript_url(value: &str) -> bool {
    let scheme: String = value
        .trim_matches(|character: char| character <= ' ')
        .chars()
        .filter(|character| !matches!(character, '\t' | '\n' | '\r'))
        .take(11)
        .collect();
    scheme.eq_ignore_ascii_case("javascript:")
}

fn is_navigating_url_attribute(element: &QualName, attribute: &QualName) -> bool {
    if element.ns == ns!(html) && attribute.ns == ns!() {
        return matches!(
            (&element.local, &attribute.local),
            (
                &local_name!("a") | &local_name!("area") | &local_name!("base"),
                &local_name!("href")
            ) | (&local_name!("form"), &local_name!("action"))
                | (
                    &local_name!("input") | &local_name!("button"),
                    &local_name!("formaction")
                )
                | (&local_name!("iframe"), &local_name!("src"))
        );
    }
    element.ns == ns!(svg)
        && element.local == local_name!("a")
        && attribute.local == local_name!("href")
        && (attribute.ns == ns!() || attribute.ns == ns!(xlink))
}

impl Sanitizer {
    fn compiled(&self) -> &SanitizerIndex {
        self.index.get_or_init(|| SanitizerIndex::build(self))
    }

    pub fn action(&self, name: &QualName) -> SanitizerAction {
        let index = self.compiled();
        let key = qual_key(name);
        if index.replace_with_children_elements.contains(&key) {
            return SanitizerAction::ReplaceWithChildren;
        }
        let removed = match &index.elements {
            Some(elements) => !elements.contains_key(&key),
            None => index.remove_elements.contains(&key),
        };
        if removed {
            SanitizerAction::Remove
        } else {
            SanitizerAction::Keep
        }
    }

    pub fn allows_processing_instruction(&self, target: &str) -> bool {
        let index = self.compiled();
        match &index.processing_instructions {
            Some(list) => list.contains(target),
            None => !index.remove_processing_instructions.contains(target),
        }
    }

    pub fn allows_attribute(&self, attribute: &QualName, value: &str, element: &QualName) -> bool {
        let index = self.compiled();
        let element_key = qual_key(element);
        let attribute_key = qual_key(attribute);
        let local = index
            .elements
            .as_ref()
            .and_then(|elements| elements.get(&element_key));
        let local_attributes = local.and_then(|item| item.attributes.as_ref());
        if local
            .and_then(|item| item.remove_attributes.as_ref())
            .is_some_and(|set| set.contains(&attribute_key))
        {
            return false;
        }
        if let Some(attributes) = &index.attributes {
            let data = self.data_attributes
                && attribute.ns == ns!()
                && attribute.local.starts_with("data-");
            if !attributes.contains(&attribute_key)
                && !local_attributes.is_some_and(|set| set.contains(&attribute_key))
                && !data
            {
                return false;
            }
        } else if let Some(set) = local_attributes {
            if !set.contains(&attribute_key) {
                return false;
            }
        } else if index.remove_attributes.contains(&attribute_key) {
            return false;
        }
        if self.javascript_urls {
            return true;
        }
        if is_navigating_url_attribute(element, attribute) && contains_javascript_url(value) {
            return false;
        }
        if element.ns == ns!(mathml)
            && attribute.local == local_name!("href")
            && (attribute.ns == ns!() || attribute.ns == ns!(xlink))
            && contains_javascript_url(value)
        {
            return false;
        }
        let animating = element.ns == ns!(svg)
            && matches!(
                element.local,
                local_name!("animate") | local_name!("animateTransform") | local_name!("set")
            )
            && attribute.ns == ns!()
            && attribute.local == local_name!("attributeName");
        !(animating && value.split_once(':').map_or(value, |(_, local)| local) == "href")
    }
}
